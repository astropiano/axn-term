//! ACP (Agent Client Protocol) agent pipes: shell-less agent processes —
//! spawned children with piped stdio carrying newline-delimited JSON-RPC.
//! Stdout lines and the exit code go out on `acp-event-<id>`; stderr is
//! inherited so it lands in the app log.
//!
//! Locking rule: `ACP_PROCESSES` (and each child's own mutex) is only ever
//! held for non-blocking work — a map lookup, a channel send, `try_wait`,
//! `kill`. The commands are synchronous and run on the main thread, so a
//! lock held across a pipe write or a `wait()` would freeze every window.

use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

struct AcpProcess {
    /// Lines queued for the writer thread, which owns the child's stdin.
    /// Dropping it ends that thread and so closes stdin.
    input: Sender<String>,
    child: Arc<Mutex<Child>>,
}

static ACP_PROCESSES: LazyLock<Mutex<HashMap<String, AcpProcess>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static ACP_COUNTER: AtomicU64 = AtomicU64::new(1);

/// How long a child whose stdout ended gets to exit on its own (its stdin
/// is closed first) before it is killed. A child that is merely exiting is
/// reaped within the first poll.
const EXIT_GRACE: Duration = Duration::from_secs(2);
const EXIT_POLL: Duration = Duration::from_millis(20);

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase")]
enum AcpEvent {
    Line { line: String },
    Exit { code: Option<i32> },
}

/// Writes queued lines to the child's stdin in order, off the main thread:
/// an agent that is not reading would otherwise block the caller once the
/// pipe buffer is full. Same shape as `pty::spawn_input_writer`. Ends when
/// the sender is dropped or the pipe breaks; stdin closes with it.
fn spawn_input_writer(mut stdin: std::process::ChildStdin) -> Sender<String> {
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    std::thread::spawn(move || {
        for line in rx {
            if writeln!(stdin, "{line}").and_then(|_| stdin.flush()).is_err() {
                break;
            }
        }
    });
    tx
}

/// Stdout as lines, decoded lossily: one invalid UTF-8 byte becomes U+FFFD
/// instead of ending the stream (`BufRead::lines` errors on it). Stops at
/// EOF, on a read error, or when `on_line` returns false.
fn read_lines(stdout: impl std::io::Read, mut on_line: impl FnMut(String) -> bool) {
    let mut reader = std::io::BufReader::new(stdout);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
        if buf.last() == Some(&b'\n') {
            buf.pop();
            if buf.last() == Some(&b'\r') {
                buf.pop();
            }
        }
        if !on_line(String::from_utf8_lossy(&buf).into_owned()) {
            return;
        }
    }
}

/// Reap a child whose stdout is gone. The child's mutex is only taken for
/// `try_wait`/`kill`, never across a blocking wait, so `acp_close` can
/// always get in. A child still running after `EXIT_GRACE` (it closed
/// stdout but kept going, and ignored the stdin EOF) is killed: with no
/// stdout it can never answer again, and without an exit event the UI
/// would show it as alive forever.
fn reap(child: &Mutex<Child>) -> Option<i32> {
    let deadline = Instant::now() + EXIT_GRACE;
    let mut killed = false;
    loop {
        {
            let mut child = child.lock().unwrap();
            match child.try_wait() {
                Ok(Some(status)) => return status.code(),
                Ok(None) => {}
                Err(_) => return None,
            }
            if !killed && Instant::now() >= deadline {
                let _ = child.kill();
                killed = true;
            }
        }
        std::thread::sleep(EXIT_POLL);
    }
}

fn spawn_process(
    command: &str,
    args: &[String],
    cwd: Option<&str>,
    emit: impl Fn(&str, AcpEvent) -> bool + Send + 'static,
) -> Result<String, String> {
    let mut cmd = Command::new(command);
    cmd.args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    // GUI launches inherit launchd's minimal PATH — agent binaries installed
    // per-user (`~/.local/bin/vibe-acp`, Homebrew, npm globals) would not
    // resolve. Reuse the login-shell PATH captured for plugin_exec.
    #[cfg(unix)]
    if let Some(path) = crate::exec::login_shell_path() {
        cmd.env("PATH", path);
    }
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    let mut child = cmd.spawn().map_err(|e| format!("spawn {command}: {e}"))?;
    let (Some(stdout), Some(stdin)) = (child.stdout.take(), child.stdin.take()) else {
        let _ = child.kill();
        let _ = child.wait();
        return Err("no stdio pipes".into());
    };
    let id = format!("acp-{}", ACP_COUNTER.fetch_add(1, Ordering::Relaxed));
    let child = Arc::new(Mutex::new(child));
    ACP_PROCESSES.lock().unwrap().insert(
        id.clone(),
        AcpProcess { input: spawn_input_writer(stdin), child: Arc::clone(&child) },
    );
    let id2 = id.clone();
    std::thread::spawn(move || {
        read_lines(stdout, |line| emit(&id2, AcpEvent::Line { line }));
        // Stdout is done: close stdin (an agent waiting on it then exits)
        // but keep the entry until the child is reaped, so `acp_close` can
        // still kill a child that outlives its stdout.
        if let Some(p) = ACP_PROCESSES.lock().unwrap().get_mut(&id2) {
            p.input = std::sync::mpsc::channel().0;
        }
        let code = reap(&child);
        // Only our own entry: `acp_close` may have removed it already.
        {
            let mut map = ACP_PROCESSES.lock().unwrap();
            if map.get(&id2).is_some_and(|p| Arc::ptr_eq(&p.child, &child)) {
                map.remove(&id2);
            }
        }
        let _ = emit(&id2, AcpEvent::Exit { code });
    });
    Ok(id)
}

/// Queue a line for the child's stdin. Never blocks: the writer thread does
/// the pipe write.
fn write_line(id: &str, line: String) -> Result<(), String> {
    let map = ACP_PROCESSES.lock().unwrap();
    let p = map.get(id).ok_or("no such acp process")?;
    p.input.send(line).map_err(|_| "acp process closed".to_string())
}

fn kill(process: AcpProcess) {
    // Dropping `input` closes stdin once the writer thread is unblocked —
    // the kill below breaks the pipe it may be stuck on.
    let mut child = process.child.lock().unwrap();
    let _ = child.kill();
    // Returns promptly after SIGKILL/TerminateProcess; the status is cached
    // for the reader thread's `try_wait`.
    let _ = child.wait();
}

fn close_process(id: &str) {
    let process = ACP_PROCESSES.lock().unwrap().remove(id);
    if let Some(process) = process {
        kill(process);
    }
}

/// Kill every ACP child still running. Called on every process-exit path:
/// `std::process::exit` runs no destructors, and an agent would otherwise
/// live on as an orphan.
pub(crate) fn kill_all() {
    let processes: Vec<AcpProcess> =
        ACP_PROCESSES.lock().unwrap().drain().map(|(_, p)| p).collect();
    if processes.is_empty() {
        return;
    }
    log::info!("killing {} leftover ACP process(es) before exit", processes.len());
    for process in processes {
        kill(process);
    }
}

#[tauri::command]
pub fn acp_spawn(
    app: AppHandle,
    command: String,
    args: Vec<String>,
    cwd: Option<String>,
) -> Result<String, String> {
    spawn_process(&command, &args, cwd.as_deref(), move |id, e| {
        app.emit(&format!("acp-event-{id}"), e).is_ok()
    })
}

#[tauri::command]
pub fn acp_write(id: String, line: String) -> Result<(), String> {
    write_line(&id, line)
}

#[tauri::command]
pub fn acp_close(id: String) -> Result<(), String> {
    close_process(&id);
    Ok(())
}

#[cfg(all(test, unix))]
mod acp_tests {
    use super::*;
    use std::sync::mpsc::{channel, Receiver};

    /// `kill_all` empties the process-global map, so the tests in this
    /// module must not overlap.
    static SERIAL: Mutex<()> = Mutex::new(());
    const TIMEOUT: Duration = Duration::from_secs(10);

    fn sh(script: &str) -> (String, Receiver<AcpEvent>) {
        let (tx, rx) = channel();
        let id = spawn_process("sh", &["-c".into(), script.into()], None, move |_, e| {
            tx.send(e).is_ok()
        })
        .unwrap();
        (id, rx)
    }

    fn line(s: &str) -> AcpEvent {
        AcpEvent::Line { line: s.into() }
    }

    fn registered(id: &str) -> bool {
        ACP_PROCESSES.lock().unwrap().contains_key(id)
    }

    #[test]
    fn lines_round_trip_and_the_exit_code_is_reported() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let (id, rx) = sh("read l; echo \"got $l\"; exit 3");
        write_line(&id, "hello".into()).unwrap();
        assert_eq!(rx.recv_timeout(TIMEOUT).unwrap(), line("got hello"));
        assert_eq!(rx.recv_timeout(TIMEOUT).unwrap(), AcpEvent::Exit { code: Some(3) });
        assert!(!registered(&id));
        assert!(write_line(&id, "late".into()).is_err());
    }

    #[test]
    fn an_invalid_utf8_byte_does_not_end_the_stream() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let (_id, rx) = sh("printf 'a\\377b\\r\\nnext\\n'");
        assert_eq!(rx.recv_timeout(TIMEOUT).unwrap(), line("a\u{fffd}b"));
        assert_eq!(rx.recv_timeout(TIMEOUT).unwrap(), line("next"));
        assert_eq!(rx.recv_timeout(TIMEOUT).unwrap(), AcpEvent::Exit { code: Some(0) });
    }

    /// The audited freeze: stdout closed while the child keeps running. The
    /// reader used to sit in `wait()` holding the map lock, so the next
    /// write/close blocked forever.
    #[test]
    fn a_child_that_closed_stdout_can_still_be_written_to_and_closed() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let (id, rx) = sh("exec 1>&-; exec sleep 30");
        // Let the reader hit EOF and start reaping.
        std::thread::sleep(Duration::from_millis(200));
        let started = Instant::now();
        let _ = write_line(&id, "ping".into());
        close_process(&id);
        assert!(started.elapsed() < Duration::from_secs(1));
        assert_eq!(rx.recv_timeout(TIMEOUT).unwrap(), AcpEvent::Exit { code: None });
        assert!(!registered(&id));
    }

    #[test]
    fn a_child_that_closed_stdout_gets_stdin_eof_and_its_exit_is_reported() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        // `cat` only ends when its stdin does.
        let (id, rx) = sh("exec 1>&-; cat >/dev/null; exit 5");
        let started = Instant::now();
        assert_eq!(rx.recv_timeout(TIMEOUT).unwrap(), AcpEvent::Exit { code: Some(5) });
        assert!(started.elapsed() < EXIT_GRACE);
        assert!(!registered(&id));
    }

    #[test]
    fn a_child_that_outlives_its_stdout_is_killed_after_the_grace() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let (id, rx) = sh("exec 1>&- 0<&-; exec sleep 30");
        assert_eq!(rx.recv_timeout(TIMEOUT).unwrap(), AcpEvent::Exit { code: None });
        assert!(!registered(&id));
    }

    #[test]
    fn writing_to_a_child_that_never_reads_does_not_block() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let (id, rx) = sh("exec sleep 30");
        // Far beyond any pipe buffer.
        let chunk = "x".repeat(1 << 20);
        let started = Instant::now();
        for _ in 0..8 {
            write_line(&id, chunk.clone()).unwrap();
        }
        close_process(&id);
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(rx.recv_timeout(TIMEOUT).unwrap(), AcpEvent::Exit { code: None });
    }

    #[test]
    fn kill_all_ends_every_process() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let (a, rx_a) = sh("exec sleep 30");
        let (b, rx_b) = sh("exec 1>&-; exec sleep 30");
        kill_all();
        assert!(!registered(&a) && !registered(&b));
        assert_eq!(rx_a.recv_timeout(TIMEOUT).unwrap(), AcpEvent::Exit { code: None });
        assert_eq!(rx_b.recv_timeout(TIMEOUT).unwrap(), AcpEvent::Exit { code: None });
    }
}
