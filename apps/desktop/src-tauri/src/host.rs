//! Host sidecar: the standalone `AxnTerm.Host` .NET process this device
//! runs while "Share this device" is on — the merged gateway+session-host
//! with embedded auth (`apps/host`). One process, no scenario, no docker.
//!
//! Resolution order for what to spawn:
//! 1. `AXN_HOST_DLL` → `dotnet <dll>` (built output)
//! 2. `AXN_HOST_PROJECT` → `dotnet run --project <csproj>` (repo dev)
//! 3. `axn-term-host` next to the app binary (packaged sidecar — the
//!    self-contained publish the plan's packaging milestone ships)
//!
//! The child gets `AXN_STATE_DIR` (its signing key, admin token and
//! device roster live under `<state>/host/`) and `AXN_HOST_PORT`.

use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::collections::VecDeque;
use tauri::State;
use crate::persist::state_dir;
use crate::AppState;

const DEFAULT_PORT: u16 = 7683;
const LOG_TAIL: usize = 200;

pub(crate) struct HostChild {
    pub(crate) child: Mutex<Option<Child>>,
    pub(crate) port: Mutex<Option<u16>>,
    pub(crate) last_error: Mutex<Option<String>>,
    pub(crate) log: Mutex<VecDeque<String>>,
}

impl HostChild {
    pub(crate) fn new() -> Self {
        Self {
            child: Mutex::new(None),
            port: Mutex::new(None),
            last_error: Mutex::new(None),
            log: Mutex::new(VecDeque::new()),
        }
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HostStatus {
    pub(crate) state: &'static str, // stopped | running | error
    pub(crate) pid: Option<u32>,
    pub(crate) port: Option<u16>,
    pub(crate) url: Option<String>,
    pub(crate) error: Option<String>,
    pub(crate) log_tail: Vec<String>,
}

pub(crate) fn snapshot(host: &HostChild) -> HostStatus {
    let mut child_guard = host.child.lock().unwrap();
    // A child that exited on its own is 'error' — surface its log tail.
    let ended = child_guard.as_mut().and_then(|c| match c.try_wait() {
        Ok(Some(status)) => Some(format!("the host stopped unexpectedly ({status})")),
        Ok(None) => None,
        Err(e) => Some(format!("the host cannot be checked: {e}")),
    });
    if ended.is_some() {
        *child_guard = None;
        *host.last_error.lock().unwrap() = ended;
    }
    let pid = child_guard.as_ref().map(|c| c.id());
    let port = *host.port.lock().unwrap();
    let error = host.last_error.lock().unwrap().clone();
    let state = if pid.is_some() {
        "running"
    } else if error.is_some() {
        "error"
    } else {
        "stopped"
    };
    HostStatus {
        state,
        pid,
        port,
        url: if pid.is_some() { port.map(|p| format!("http://127.0.0.1:{p}")) } else { None },
        error,
        log_tail: host.log.lock().unwrap().iter().cloned().collect(),
    }
}

fn push_log(host: &HostChild, line: String) {
    let mut log = host.log.lock().unwrap();
    log.push_back(line);
    while log.len() > LOG_TAIL {
        log.pop_front();
    }
}

/// `dotnet` on PATH — falling back to the usual install locations, since a
/// GUI app's PATH rarely includes the user's toolchain edits.
fn resolve_dotnet() -> String {
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            let candidate = dir.join(if cfg!(windows) { "dotnet.exe" } else { "dotnet" });
            if candidate.exists() {
                return candidate.display().to_string();
            }
        }
    }
    let mut candidates: Vec<std::path::PathBuf> = vec![
        "/usr/local/share/dotnet/dotnet".into(),
        "/usr/share/dotnet/dotnet".into(),
        "/opt/homebrew/bin/dotnet".into(),
        "/usr/local/bin/dotnet".into(),
    ];
    if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
        candidates.push(std::path::PathBuf::from(home).join(".dotnet/dotnet"));
    }
    for c in candidates {
        if c.exists() {
            return c.display().to_string();
        }
    }
    // Not found — let the OS PATH lookup report the real error.
    "dotnet".to_string()
}

/// What to spawn: (program, args, working dir).
fn host_command() -> Result<(String, Vec<String>, Option<std::path::PathBuf>), String> {
    if let Ok(dll) = std::env::var("AXN_HOST_DLL") {
        return Ok((resolve_dotnet(), vec![dll], None));
    }
    if let Ok(project) = std::env::var("AXN_HOST_PROJECT") {
        let dir = std::path::PathBuf::from(&project)
            .parent()
            .map(|p| p.to_path_buf());
        return Ok((resolve_dotnet(), vec!["run".into(), "--project".into(), project], dir));
    }
    // Packaged sidecar: next to the current executable.
    if let Ok(exe) = std::env::current_exe() {
        let name = if cfg!(windows) { "axn-term-host.exe" } else { "axn-term-host" };
        let sidecar = exe.with_file_name(name);
        if sidecar.exists() {
            return Ok((sidecar.display().to_string(), vec![], None));
        }
    }
    Err("no host binary: set AXN_HOST_PROJECT (dev) or AXN_HOST_DLL, or install the bundled axn-term-host".to_string())
}

fn pick_port() -> u16 {
    use std::net::TcpListener;
    if TcpListener::bind(("0.0.0.0", DEFAULT_PORT)).is_ok() {
        DEFAULT_PORT
    } else {
        TcpListener::bind(("127.0.0.1", 0))
            .and_then(|l| l.local_addr())
            .map(|a| a.port())
            .unwrap_or(DEFAULT_PORT)
    }
}

#[tauri::command]
pub(crate) fn host_status(state: State<'_, AppState>) -> HostStatus {
    snapshot(&state.host)
}

#[tauri::command]
pub(crate) fn host_start(state: State<'_, AppState>, port: Option<u16>) -> Result<HostStatus, String> {
    start(&state.host, port)
}

fn start(host: &Arc<HostChild>, port: Option<u16>) -> Result<HostStatus, String> {
    let current = snapshot(host);
    if current.state == "running" {
        return Ok(current);
    }
    *host.last_error.lock().unwrap() = None;

    let (program, args, dir) = match host_command() {
        Ok(v) => v,
        Err(e) => {
            *host.last_error.lock().unwrap() = Some(e.clone());
            return Err(e);
        }
    };
    let port = port.unwrap_or_else(pick_port);
    let axn_state = state_dir()?;

    // Direct exec — the bundled sidecar needs no shell, and `resolve_dotnet`
    // covers the dev paths where a GUI PATH wouldn't find the toolchain.
    let mut cmd = Command::new(&program);
    cmd.args(&args);
    // Never inherit the app's arbitrary cwd — anything walking the tree
    // below it (ASP.NET file providers, future watchers) would roam a
    // random directory. The state dir is the only cwd the host needs.
    cmd.current_dir(dir.as_deref().unwrap_or(&axn_state));
    cmd.env("AXN_STATE_DIR", &axn_state)
        .env("AXN_HOST_PORT", port.to_string())
        // dev machines may run a newer SDK than the target TFM.
        .env("DOTNET_ROLL_FORWARD", "LatestMajor")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    crate::devhmr::own_process_group(&mut cmd);
    die_with_parent(&mut cmd);

    let mut child = cmd.spawn().map_err(|e| {
        let msg = format!("host spawn failed: {e}");
        *host.last_error.lock().unwrap() = Some(msg.clone());
        msg
    })?;

    // Log tail — the host's console output is the only diagnostic surface
    // the settings page can show.
    if let Some(out) = child.stdout.take() {
        let log = host.clone();
        std::thread::spawn(move || {
            use std::io::{BufRead, BufReader};
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                push_log(&log, line);
            }
        });
    }
    if let Some(err) = child.stderr.take() {
        let log = host.clone();
        std::thread::spawn(move || {
            use std::io::{BufRead, BufReader};
            for line in BufReader::new(err).lines().map_while(Result::ok) {
                push_log(&log, line);
            }
        });
    }

    *host.child.lock().unwrap() = Some(child);
    *host.port.lock().unwrap() = Some(port);
    Ok(snapshot(host))
}

/// Kill the sidecar (and its process group) if it is running. Part of
/// `crate::shutdown_children`: the sidecar listens on every interface, so
/// one that outlived the app would keep serving terminals to the LAN with
/// no UI left to turn it off.
pub(crate) fn stop(host: &HostChild) {
    let mut guard = host.child.lock().unwrap();
    if let Some(mut child) = guard.take() {
        crate::devhmr::kill_process_group(&mut child);
    }
    *host.port.lock().unwrap() = None;
}

#[tauri::command]
pub(crate) fn host_stop(state: State<'_, AppState>) -> HostStatus {
    stop(&state.host);
    snapshot(&state.host)
}

/// Linux: have the kernel SIGKILL the sidecar when the app dies without
/// running `stop` — a SIGKILL, a crash, an abort. `setsid` (see
/// `own_process_group`) otherwise detaches it from everything that would
/// take it down with the app.
///
/// The signal fires when the *thread* that spawned the child exits, so the
/// spawn must stay on a thread that lives as long as the app: `host_start`
/// is a synchronous command and runs on the main thread. It only reaches
/// the direct child — under the `AXN_HOST_PROJECT` dev path that is
/// `dotnet run`, not the host it launches.
#[cfg(target_os = "linux")]
fn die_with_parent(cmd: &mut Command) {
    use std::os::unix::process::CommandExt;
    let parent = nix::unistd::getpid();
    // SAFETY: prctl, getppid and _exit are async-signal-safe and touch no
    // parent state.
    unsafe {
        cmd.pre_exec(move || {
            nix::sys::prctl::set_pdeathsig(nix::sys::signal::Signal::SIGKILL)
                .map_err(std::io::Error::from)?;
            // The app died between fork and prctl: nothing will signal us.
            if nix::unistd::getppid() != parent {
                nix::libc::_exit(1);
            }
            Ok(())
        });
    }
}

#[cfg(not(target_os = "linux"))]
fn die_with_parent(_cmd: &mut Command) {}

/// The host's admin credential — the local UI's proof it owns this host.
/// Read from `<state>/host/admin-token` (mode 0600, same user).
#[tauri::command]
pub(crate) fn host_admin_token() -> Result<String, String> {
    let path = state_dir()?.join("host").join("admin-token");
    std::fs::read_to_string(&path)
        .map(|s| s.trim().to_string())
        .map_err(|e| format!("admin token not readable ({path:?}): {e}"))
}

#[cfg(all(test, target_os = "linux"))]
mod host_tests {
    use super::*;

    fn host_running(cmd: &mut Command) -> Arc<HostChild> {
        let host = Arc::new(HostChild::new());
        *host.child.lock().unwrap() = Some(cmd.spawn().unwrap());
        *host.port.lock().unwrap() = Some(DEFAULT_PORT);
        host
    }

    #[test]
    fn starting_a_running_host_returns_its_status() {
        let host = host_running(Command::new("sleep").arg("30"));
        let (tx, rx) = std::sync::mpsc::channel();
        let starter = host.clone();
        std::thread::spawn(move || tx.send(start(&starter, None).map(|s| (s.state, s.port))));
        let status = rx.recv_timeout(std::time::Duration::from_secs(10)).expect("host start hangs");
        assert_eq!(status, Ok(("running", Some(DEFAULT_PORT))));
        stop(&host);
        assert_eq!(snapshot(&host).state, "stopped");
    }

    #[test]
    fn a_host_that_exited_on_its_own_is_an_error() {
        let host = host_running(Command::new("sh").args(["-c", "exit 3"]));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        let mut status = snapshot(&host);
        while status.state == "running" && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(10));
            status = snapshot(&host);
        }
        assert_eq!((status.state, status.pid, status.url), ("error", None, None));
        assert!(status.error.unwrap().contains("exit status: 3"));
        assert_eq!(snapshot(&host).state, "error");
    }

    /// The kernel ties the parent-death signal to the spawning thread, so a
    /// short-lived thread stands in for the app dying without cleanup.
    #[test]
    fn the_sidecar_is_killed_when_its_spawner_goes_away() {
        use nix::sys::signal::kill;
        use nix::unistd::Pid;
        let mut child = std::thread::spawn(|| {
            let mut cmd = Command::new("sleep");
            cmd.arg("30");
            crate::devhmr::own_process_group(&mut cmd);
            die_with_parent(&mut cmd);
            cmd.spawn().unwrap()
        })
        .join()
        .unwrap();
        let status = child.wait().unwrap();
        use std::os::unix::process::ExitStatusExt;
        assert_eq!(status.signal(), Some(nix::libc::SIGKILL));
        assert!(kill(Pid::from_raw(child.id() as i32), None).is_err());
    }
}
