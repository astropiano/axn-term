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
use std::sync::Mutex;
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
    let mut dead = false;
    if let Some(c) = child_guard.as_mut() {
        match c.try_wait() {
            Ok(Some(_)) => dead = true,
            Ok(None) => {}
            Err(_) => dead = true,
        }
    }
    let pid = child_guard.as_ref().map(|c| c.id());
    if dead {
        *child_guard = None;
    }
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
    {
        let guard = state.host.child.lock().unwrap();
        if guard.is_some() {
            return Ok(snapshot(&state.host));
        }
    }
    *state.host.last_error.lock().unwrap() = None;

    let (program, args, dir) = match host_command() {
        Ok(v) => v,
        Err(e) => {
            *state.host.last_error.lock().unwrap() = Some(e.clone());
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

    let mut child = cmd.spawn().map_err(|e| {
        let msg = format!("host spawn failed: {e}");
        *state.host.last_error.lock().unwrap() = Some(msg.clone());
        msg
    })?;

    // Log tail — the host's console output is the only diagnostic surface
    // the settings page can show.
    if let Some(out) = child.stdout.take() {
        let log = state.host.clone();
        std::thread::spawn(move || {
            use std::io::{BufRead, BufReader};
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                push_log(&log, line);
            }
        });
    }
    if let Some(err) = child.stderr.take() {
        let log = state.host.clone();
        std::thread::spawn(move || {
            use std::io::{BufRead, BufReader};
            for line in BufReader::new(err).lines().map_while(Result::ok) {
                push_log(&log, line);
            }
        });
    }

    *state.host.child.lock().unwrap() = Some(child);
    *state.host.port.lock().unwrap() = Some(port);
    Ok(snapshot(&state.host))
}

#[tauri::command]
pub(crate) fn host_stop(state: State<'_, AppState>) -> HostStatus {
    let mut guard = state.host.child.lock().unwrap();
    if let Some(mut child) = guard.take() {
        crate::devhmr::kill_process_group(&mut child);
    }
    *state.host.port.lock().unwrap() = None;
    drop(guard);
    snapshot(&state.host)
}

/// The host's admin credential — the local UI's proof it owns this host.
/// Read from `<state>/host/admin-token` (mode 0600, same user).
#[tauri::command]
pub(crate) fn host_admin_token() -> Result<String, String> {
    let path = state_dir()?.join("host").join("admin-token");
    std::fs::read_to_string(&path)
        .map(|s| s.trim().to_string())
        .map_err(|e| format!("admin token not readable ({path:?}): {e}"))
}
