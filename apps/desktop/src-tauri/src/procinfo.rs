//! Process inspection commands: foreground process, cwd, tty, and
//! system/session memory statistics (platform-specific readers).

use tauri::{AppHandle, Manager};
use crate::pty::{session_shell_pid, with_state_blocking};
use crate::AppState;

#[cfg(target_os = "macos")]
pub(crate) fn run_command_with_fallbacks(binaries: &[&str], args: &[&str]) -> Option<String> {
    for binary in binaries {
        let mut cmd = std::process::Command::new(binary);
        for arg in args {
            cmd.arg(arg);
        }
        if let Ok(output) = cmd.output() {
            if output.status.success() {
                if let Ok(s) = String::from_utf8(output.stdout) {
                    let s = s.trim();
                    if !s.is_empty() {
                        return Some(s.to_string());
                    }
                }
            }
        }
    }
    None
}

/// Basename of an argv token — strips leading hyphens from login-shell
/// argv0 names (e.g. "-zsh" -> "zsh") and reduces paths to the file name.
pub(crate) fn argv_basename(token: &str) -> String {
    let name = token.trim().trim_start_matches('-');
    std::path::Path::new(name)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(name)
        .to_string()
}

pub(crate) const SCRIPT_EXTS: [&str; 8] = ["py", "js", "mjs", "cjs", "ts", "sh", "rb", "pl"];

pub(crate) fn strip_script_ext(name: String) -> String {
    if let Some((stem, ext)) = name.rsplit_once('.') {
        if SCRIPT_EXTS.contains(&ext) {
            return stem.to_string();
        }
    }
    name
}

/// Interpreters/launchers whose real program sits in a later argv slot —
/// `python3.13 /x/bin/vibe` should identify as `vibe`, not `python3.13`,
/// or process-bound plugins (`processPattern`) and session icons miss.
pub(crate) fn is_interpreter(name: &str) -> bool {
    let stem = name.trim_end_matches(|c: char| c.is_ascii_digit() || c == '.');
    matches!(
        stem,
        "python" | "node" | "bun" | "deno" | "ruby" | "perl" | "sh" | "bash" | "zsh" | "fish"
    )
}

/// Derive the process identity from argv: scripts run through an
/// interpreter resolve to the script name (`vibe`, `cli`), `python -m pkg`
/// to the module name. Everything else is the argv0 basename.
pub(crate) fn process_identity(argv: &[String]) -> Option<String> {
    let first = argv_basename(argv.first()?);
    if is_interpreter(&first) {
        match argv.get(1).map(String::as_str) {
            Some("-m") => {
                if let Some(module) = argv.get(2) {
                    return Some(module.clone());
                }
            }
            Some(arg) if arg.contains('/') => {
                return Some(strip_script_ext(argv_basename(arg)));
            }
            _ => {}
        }
    }
    Some(first)
}

#[cfg_attr(not(unix), allow(dead_code))]
pub(crate) fn process_name(pid: u32) -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        // /proc/<pid>/cmdline carries NUL-separated argv — exact tokens.
        let argv: Vec<String> = std::fs::read(format!("/proc/{}/cmdline", pid))
            .ok()?
            .split(|b| *b == 0)
            .filter(|s| !s.is_empty())
            .map(|s| String::from_utf8_lossy(s).into_owned())
            .collect();
        process_identity(&argv).or_else(|| {
            std::fs::read_to_string(format!("/proc/{}/comm", pid))
                .ok()
                .map(|s| argv_basename(&s))
        })
    }
    #[cfg(target_os = "macos")]
    {
        // Exact argv tokens — needed to unwrap interpreter scripts (comm
        // alone reports e.g. `python` for `vibe`). Processes of another user
        // refuse KERN_PROCARGS2; proc_name still yields their comm.
        macos_argv(pid)
            .and_then(|argv| process_identity(&argv))
            .or_else(|| macos_comm(pid))
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = pid;
        None
    }
}

pub(crate) fn process_cwd(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    #[cfg(target_os = "linux")]
    {
        std::fs::read_link(format!("/proc/{}/cwd", pid))
            .ok()
            .map(|p| p.to_string_lossy().to_string())
    }
    #[cfg(target_os = "macos")]
    {
        macos_cwd(pid)
    }
    #[cfg(windows)]
    {
        windows_process_cwd(pid)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        let _ = pid;
        None
    }
}

/// Current working directory of another process. Windows has no user-mode
/// syscall for it: read the remote PEB — `NtQueryInformationProcess` locates
/// it, then `RTL_USER_PROCESS_PARAMETERS.CurrentDirectory` holds the path.
/// The same mechanism conpty-aware tools (Windows Terminal, wezterm) use.
#[cfg(windows)]
fn windows_process_cwd(pid: u32) -> Option<String> {
    use std::ffi::c_void;
    use windows_sys::Wdk::System::Threading::{
        NtQueryInformationProcess, ProcessBasicInformation,
    };
    use windows_sys::Win32::Foundation::{CloseHandle, UNICODE_STRING};
    use windows_sys::Win32::System::Diagnostics::Debug::ReadProcessMemory;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_BASIC_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION,
        PROCESS_VM_READ, PEB,
    };

    /// Byte offset of `RTL_USER_PROCESS_PARAMETERS.CurrentDirectory.DosPath`
    /// on x64 — the windows-sys struct stops short of that field.
    const CURRENT_DIRECTORY_DOS_PATH: usize = 0x38;

    unsafe fn read<T: Copy>(process: *mut c_void, address: *const c_void) -> Option<T> {
        let mut value: T = std::mem::zeroed();
        (ReadProcessMemory(
            process,
            address,
            (&mut value as *mut T).cast::<c_void>(),
            std::mem::size_of::<T>(),
            std::ptr::null_mut(),
        ) != 0)
            .then_some(value)
    }

    let process =
        unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, 0, pid) };
    if process.is_null() {
        return None;
    }
    let cwd = unsafe {
        (|| {
            let mut pbi: PROCESS_BASIC_INFORMATION = std::mem::zeroed();
            if NtQueryInformationProcess(
                process,
                ProcessBasicInformation,
                (&mut pbi as *mut PROCESS_BASIC_INFORMATION).cast(),
                std::mem::size_of::<PROCESS_BASIC_INFORMATION>() as u32,
                std::ptr::null_mut(),
            ) != 0
            {
                return None;
            }
            let peb: PEB = read(process, pbi.PebBaseAddress.cast())?;
            let curdir: UNICODE_STRING = read(
                process,
                peb.ProcessParameters
                    .cast::<u8>()
                    .add(CURRENT_DIRECTORY_DOS_PATH)
                    .cast(),
            )?;
            if curdir.Buffer.is_null() || curdir.Length == 0 || curdir.Length > 0x8000 {
                return None;
            }
            let mut wide = vec![0u16; curdir.Length as usize / 2];
            if ReadProcessMemory(
                process,
                curdir.Buffer.cast::<c_void>(),
                wide.as_mut_ptr().cast(),
                curdir.Length as usize,
                std::ptr::null_mut(),
            ) == 0
            {
                return None;
            }
            String::from_utf16(&wide).ok()
        })()
    };
    unsafe {
        CloseHandle(process);
    }
    cwd
}

/// argv out of a `KERN_PROCARGS2` buffer: a native-endian `int argc`, the
/// NUL-terminated exec path, NUL padding, then `argc` NUL-terminated
/// strings (the environment follows and is ignored).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn parse_procargs2(buf: &[u8]) -> Option<Vec<String>> {
    let argc = i32::from_ne_bytes(buf.get(..4)?.try_into().ok()?);
    if argc <= 0 {
        return None;
    }
    let rest = &buf[4..];
    let mut start = rest.iter().position(|b| *b == 0)?;
    while rest.get(start) == Some(&0) {
        start += 1;
    }
    let argv: Vec<String> = rest[start..]
        .split(|b| *b == 0)
        .take(argc as usize)
        .map(|s| String::from_utf8_lossy(s).into_owned())
        .collect();
    (argv.len() == argc as usize).then_some(argv)
}

#[cfg(target_os = "macos")]
pub(crate) fn macos_argv(pid: u32) -> Option<Vec<String>> {
    let mut argmax: libc::c_int = 0;
    let mut len = std::mem::size_of::<libc::c_int>();
    let mut mib = [libc::CTL_KERN, libc::KERN_ARGMAX];
    // SAFETY: mib names a c_int sysctl and len matches the out buffer.
    let ok = unsafe {
        libc::sysctl(
            mib.as_mut_ptr(),
            2,
            (&mut argmax as *mut libc::c_int).cast(),
            &mut len,
            std::ptr::null_mut(),
            0,
        )
    } == 0;
    if !ok || argmax <= 0 {
        return None;
    }
    let mut buf = vec![0u8; argmax as usize];
    let mut size = buf.len();
    let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid as libc::c_int];
    // SAFETY: buf is `size` bytes long; the kernel writes at most that much.
    let ok = unsafe {
        libc::sysctl(
            mib.as_mut_ptr(),
            3,
            buf.as_mut_ptr().cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    } == 0;
    if !ok {
        return None;
    }
    buf.truncate(size);
    parse_procargs2(&buf)
}

#[cfg(target_os = "macos")]
pub(crate) fn macos_comm(pid: u32) -> Option<String> {
    let mut buf = [0u8; 256];
    // SAFETY: buf is 256 bytes; proc_name writes a NUL-terminated name.
    let n = unsafe { libc::proc_name(pid as libc::c_int, buf.as_mut_ptr().cast(), buf.len() as u32) };
    if n <= 0 {
        return None;
    }
    let name = String::from_utf8_lossy(&buf[..n as usize]).into_owned();
    (!name.is_empty()).then(|| argv_basename(&name))
}

#[cfg(target_os = "macos")]
pub(crate) fn macos_cwd(pid: u32) -> Option<String> {
    // SAFETY: proc_vnodepathinfo is plain old data; zeroed is a valid value.
    let mut info: libc::proc_vnodepathinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_vnodepathinfo>() as libc::c_int;
    // SAFETY: the buffer is exactly `size` bytes.
    let n = unsafe {
        libc::proc_pidinfo(
            pid as libc::c_int,
            libc::PROC_PIDVNODEPATHINFO,
            0,
            (&mut info as *mut libc::proc_vnodepathinfo).cast(),
            size,
        )
    };
    if n != size {
        return None;
    }
    let path = &info.pvi_cdir.vip_path;
    // SAFETY: vip_path is a MAXPATHLEN c_char array, viewed as bytes.
    let bytes = unsafe {
        std::slice::from_raw_parts(path.as_ptr().cast::<u8>(), std::mem::size_of_val(path))
    };
    let cwd = std::ffi::CStr::from_bytes_until_nul(bytes).ok()?.to_string_lossy();
    (!cwd.is_empty()).then(|| cwd.into_owned())
}

/// What `query_sessions` can tell about a PTY.
#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum PtyQuery {
    /// Folder of its shell.
    Cwd,
    /// Name of the program in front; none while that is the shell itself.
    Process,
}

/// Folder and foreground program of any number of PTYs, answered in order.
/// The frontend asks for all of its sessions and tabs once a second: one call
/// here instead of two per session. Reads /proc (Linux) or calls
/// sysctl/proc_pidinfo (macOS) and never spawns a process.
#[tauri::command]
pub(crate) async fn query_sessions(
    app: AppHandle,
    queries: Vec<(PtyQuery, String)>,
) -> Result<Vec<Result<Option<String>, String>>, String> {
    with_state_blocking(app, move |state| {
        Ok(queries
            .iter()
            .map(|(query, id)| match query {
                PtyQuery::Cwd => session_shell_pid(state, id).map(process_cwd),
                PtyQuery::Process => foreground_process(state, id),
            })
            .collect())
    })
    .await
}

fn foreground_process(state: &AppState, session_id: &str) -> Result<Option<String>, String> {
    let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
    let session = sessions.get(session_id).ok_or("session not found")?;

    #[cfg(unix)]
    {
        let pid = {
            let master = session.master.lock().map_err(|e| e.to_string())?;
            master.process_group_leader().ok_or("no process group leader")?
        };
        // The shell itself in the foreground means an idle prompt — the
        // comm name comparison lives in the frontend but wrappers
        // (login shims, `exec` chains) make it unreliable, so answer
        // the identity question here where the shell pid is known.
        let shell_pid = session.shell_pid as i32;
        drop(sessions);
        if pid == shell_pid {
            return Ok(None);
        }
        Ok(process_name(pid as u32))
    }
    #[cfg(windows)]
    {
        // ConPTY has no foreground-pgrp read — derive it from the
        // shell's process tree (innermost shell's youngest child).
        let shell_pid = session.shell_pid;
        drop(sessions);
        Ok(windows_foreground_process(shell_pid))
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = session;
        Ok(None)
    }
}

/// Path of the running axn-term binary — the `axn-install` hidden command uses
/// it so `axn-term install` works in dev builds too, where the binary may not
/// be on PATH.
#[tauri::command]
pub(crate) fn current_exe_path() -> Result<String, String> {
    std::env::current_exe()
        .map(|p| p.to_string_lossy().to_string())
        .map_err(|e| e.to_string())
}

/// Controlling terminal of the session's PTY (`/dev/ttysNNN`, `/dev/pts/N`) —
/// lets plugins correlate out-of-band events written by processes running in
/// that PTY (e.g. agent hooks keyed by `tty`). `None` when the tty cannot be
/// determined.
#[cfg(unix)]
pub(crate) fn process_tty(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    let output = std::process::Command::new("ps")
        .args(["-o", "tty=", "-p", &pid.to_string()])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let tty = String::from_utf8_lossy(&output.stdout).trim().to_string();
    // `??` (no controlling terminal) or empty means no tty; `pts/N` and
    // `ttysNNN` are relative to /dev.
    if tty.is_empty() || tty.starts_with('?') {
        return None;
    }
    Some(if tty.starts_with("/dev/") {
        tty
    } else {
        format!("/dev/{}", tty)
    })
}

// process_tty spawns `ps`.
#[tauri::command]
pub(crate) async fn get_session_tty(app: AppHandle, session_id: String) -> Result<Option<String>, String> {
    with_state_blocking(app, move |state| {
        let pid = session_shell_pid(state, &session_id)?;
        #[cfg(unix)]
        {
            Ok(process_tty(pid))
        }
        #[cfg(not(unix))]
        {
            let _ = pid;
            Ok(None)
        }
    })
    .await
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionMemory {
    session_id: String,
    rss_kb: u64,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MemoryStats {
    total_kb: u64,
    available_kb: u64,
    swap_total_kb: u64,
    swap_free_kb: u64,
    app_rss_kb: u64,
    sessions: Vec<SessionMemory>,
}

/// One process of a session's tree, for the RAM view.
#[derive(serde::Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProcessMemory {
    pid: u32,
    ppid: u32,
    /// Executable name — basename of argv0, a login shell's leading `-` dropped.
    name: String,
    /// Full command line.
    command: String,
    rss_kb: u64,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionProcesses {
    session_id: String,
    /// The session's shell and every descendant, in table order.
    processes: Vec<ProcessMemory>,
}

/// Executable name of a `ps` command column: first word, basename, no login `-`.
#[cfg_attr(not(unix), allow(dead_code))]
pub(crate) fn command_name(command: &str) -> String {
    let first = command.split_whitespace().next().unwrap_or("");
    let base = first.rsplit('/').next().unwrap_or(first);
    base.trim_start_matches('-').to_string()
}

/// Parse `ps -A -o pid= -o ppid= -o rss= -o command=` output. Pure, so it is tested.
#[cfg_attr(not(unix), allow(dead_code))]
pub(crate) fn parse_process_table(text: &str) -> Vec<ProcessMemory> {
    text.lines()
        .filter_map(|line| {
            let mut rest = line.trim_start();
            let mut take = || {
                let end = rest.find(char::is_whitespace)?;
                let word = &rest[..end];
                rest = rest[end..].trim_start();
                Some(word)
            };
            let pid: u32 = take()?.parse().ok()?;
            let ppid: u32 = take()?.parse().ok()?;
            let rss_kb: u64 = take()?.parse().ok()?;
            let command = rest.trim().to_string();
            if command.is_empty() {
                return None;
            }
            Some(ProcessMemory { pid, ppid, name: command_name(&command), command, rss_kb })
        })
        .collect()
}

/// Every process with its name and command line — `ps` works the same on Linux and macOS.
#[cfg(unix)]
pub(crate) fn process_table_detailed() -> Vec<ProcessMemory> {
    let Ok(output) = std::process::Command::new("ps")
        .args(["-A", "-o", "pid=", "-o", "ppid=", "-o", "rss=", "-o", "command="])
        .output()
    else {
        return Vec::new();
    };
    parse_process_table(&String::from_utf8_lossy(&output.stdout))
}

/// (pid, ppid, rss_kb, exe name, image path) for every process — Windows'
/// answer to the `ps` table: a Toolhelp32 snapshot for the tree and exe
/// names, then one `OpenProcess` per pid for the working set (≈ RSS) and
/// the image path. Processes refusing `OpenProcess` report rss 0 and fall
/// back to the exe name as their command.
#[cfg(windows)]
fn windows_process_entries() -> Vec<(u32, u32, u64, String, String)> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE, MAX_PATH};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::ProcessStatus::{
        GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snap.is_null() || snap == INVALID_HANDLE_VALUE {
        return Vec::new();
    }
    let mut entries = Vec::new();
    let mut pe: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    pe.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
    let mut ok = unsafe { Process32FirstW(snap, &mut pe) };
    while ok != 0 {
        let pid = pe.th32ProcessID;
        let name_len = pe
            .szExeFile
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(pe.szExeFile.len());
        let name = String::from_utf16_lossy(&pe.szExeFile[..name_len]);
        let mut rss_kb = 0u64;
        let mut path = String::new();
        let process = unsafe {
            OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
        };
        if !process.is_null() {
            unsafe {
                let mut mc: PROCESS_MEMORY_COUNTERS = std::mem::zeroed();
                mc.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
                if GetProcessMemoryInfo(process, &mut mc, mc.cb) != 0 {
                    rss_kb = mc.WorkingSetSize as u64 / 1024;
                }
                let mut buf = [0u16; MAX_PATH as usize];
                let mut len = buf.len() as u32;
                if QueryFullProcessImageNameW(process, 0, buf.as_mut_ptr(), &mut len) != 0 {
                    path = String::from_utf16_lossy(&buf[..len as usize]);
                }
                CloseHandle(process);
            }
        }
        entries.push((pid, pe.th32ParentProcessID, rss_kb, name, path));
        ok = unsafe { Process32NextW(snap, &mut pe) };
    }
    unsafe {
        CloseHandle(snap);
    }
    entries
}

/// `"Devin.EXE"` → `"devin"` — matches the unix comm/argv0 naming the
/// frontend's `processPattern` regexes and shell-name checks expect.
#[cfg(windows)]
fn windows_exe_stem(name: &str) -> String {
    let lower = name.to_lowercase();
    lower.strip_suffix(".exe").unwrap_or(&lower).to_string()
}

/// Shells whose own children answer "what is in the foreground" — descending
/// through nested shells matches the unix pgrp-leader semantics (a `bash`
/// running `devin` reports `devin`; a bare nested `cmd` reports `cmd`).
#[cfg(windows)]
const WINDOWS_SHELL_STEMS: [&str; 9] = [
    "cmd", "powershell", "pwsh", "bash", "sh", "zsh", "fish", "nu", "xonsh",
];

/// Creation time of a process as a FILETIME u64 — the "youngest child"
/// tiebreak when a shell has several direct children.
#[cfg(windows)]
fn windows_creation_time(pid: u32) -> Option<u64> {
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME};
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if process.is_null() {
        return None;
    }
    let mut times = [FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 }; 4];
    let ok = unsafe {
        GetProcessTimes(
            process,
            &mut times[0],
            &mut times[1],
            &mut times[2],
            &mut times[3],
        )
    };
    unsafe {
        CloseHandle(process);
    }
    (ok != 0).then(|| (times[0].dwHighDateTime as u64) << 32 | times[0].dwLowDateTime as u64)
}

/// Foreground process of a ConPTY session. Windows has no `tcgetpgrp`
/// equivalent: the foreground is the command the innermost shell launched —
/// descend while the only child is another shell, then take that shell's
/// youngest direct child. A nested shell sitting at its own prompt reports
/// itself; an idle top shell reports `None`.
#[cfg(windows)]
pub(crate) fn windows_foreground_process(shell_pid: u32) -> Option<String> {
    let entries = windows_process_entries();
    let mut names = std::collections::HashMap::<u32, String>::new();
    let mut children = std::collections::HashMap::<u32, Vec<u32>>::new();
    for (pid, ppid, _, name, _) in &entries {
        names.insert(*pid, name.clone());
        children.entry(*ppid).or_default().push(*pid);
    }
    let is_shell = |pid: u32| {
        names
            .get(&pid)
            .map(|n| WINDOWS_SHELL_STEMS.contains(&windows_exe_stem(n).as_str()))
            .unwrap_or(false)
    };
    let mut node = shell_pid;
    loop {
        let kids = children.get(&node).cloned().unwrap_or_default();
        if kids.len() == 1 && is_shell(kids[0]) {
            node = kids[0];
        } else {
            break;
        }
    }
    let kids = children.get(&node).cloned().unwrap_or_default();
    if kids.is_empty() {
        return (node != shell_pid).then(|| windows_exe_stem(&names[&node]));
    }
    let youngest = kids
        .into_iter()
        .max_by_key(|&pid| windows_creation_time(pid).unwrap_or(0))?;
    names.get(&youngest).map(|n| windows_exe_stem(n))
}

#[cfg(windows)]
pub(crate) fn process_table_detailed() -> Vec<ProcessMemory> {
    windows_process_entries()
        .into_iter()
        .map(|(pid, ppid, rss_kb, name, path)| ProcessMemory {
            pid,
            ppid,
            name: windows_exe_stem(&name),
            command: if path.is_empty() { name } else { path },
            rss_kb,
        })
        .collect()
}

/// `root` and all its descendants out of `table`.
pub(crate) fn descendants(root: u32, table: &[ProcessMemory]) -> Vec<ProcessMemory> {
    let mut children = std::collections::HashMap::<u32, Vec<usize>>::new();
    for (i, p) in table.iter().enumerate() {
        children.entry(p.ppid).or_default().push(i);
    }
    let mut out = Vec::new();
    let mut stack: Vec<u32> = vec![root];
    let mut seen = std::collections::HashSet::new();
    while let Some(pid) = stack.pop() {
        if !seen.insert(pid) {
            continue;
        }
        if let Some(p) = table.iter().find(|p| p.pid == pid) {
            out.push(p.clone());
        }
        for &i in children.get(&pid).into_iter().flatten() {
            stack.push(table[i].pid);
        }
    }
    out
}

/// Per session: its shell and everything below it, with each process's own RSS.
// Polled only while the RAM view is open; `ps` blocks, so off the main thread.
#[tauri::command]
pub(crate) async fn get_session_processes(app: AppHandle) -> Result<Vec<SessionProcesses>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let sessions: Vec<(String, u32)> = state
            .sessions
            .lock()
            .map_err(|e| e.to_string())?
            .iter()
            .map(|(id, s)| (id.clone(), s.shell_pid))
            .collect();
        let table = process_table_detailed();
        Ok(sessions
            .into_iter()
            .map(|(session_id, pid)| SessionProcesses { session_id, processes: descendants(pid, &table) })
            .collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// (pid, ppid, rss_kb) for every process. `ps` is used so the same code works
/// on Linux and macOS.
#[cfg(unix)]
pub(crate) fn process_table() -> Vec<(u32, u32, u64)> {
    let Ok(output) = std::process::Command::new("ps")
        .args(["-A", "-o", "pid=", "-o", "ppid=", "-o", "rss="])
        .output()
    else {
        return Vec::new();
    };
    let Ok(text) = String::from_utf8(output.stdout) else {
        return Vec::new();
    };
    text.lines()
        .filter_map(|line| {
            let mut cols = line.split_whitespace();
            let pid = cols.next()?.parse().ok()?;
            let ppid = cols.next()?.parse().ok()?;
            let rss = cols.next()?.parse().ok()?;
            Some((pid, ppid, rss))
        })
        .collect()
}

/// (pid, ppid, rss_kb) for every process — the Toolhelp table.
#[cfg(windows)]
pub(crate) fn process_table() -> Vec<(u32, u32, u64)> {
    windows_process_entries()
        .into_iter()
        .map(|(pid, ppid, rss_kb, _, _)| (pid, ppid, rss_kb))
        .collect()
}

/// Sum the RSS of `root` and all its descendants in the process table.
pub(crate) fn rss_of_tree(
    root: u32,
    children: &std::collections::HashMap<u32, Vec<u32>>,
    rss: &std::collections::HashMap<u32, u64>,
) -> u64 {
    let mut total = 0u64;
    let mut stack = vec![root];
    let mut seen = std::collections::HashSet::new();
    while let Some(pid) = stack.pop() {
        if !seen.insert(pid) {
            continue;
        }
        total += rss.get(&pid).copied().unwrap_or(0);
        if let Some(kids) = children.get(&pid) {
            stack.extend(kids);
        }
    }
    total
}

/// (total, available, swap_total, swap_free) in kB.
#[cfg(target_os = "linux")]
pub(crate) fn system_memory() -> (u64, u64, u64, u64) {
    let mut total = 0u64;
    let mut avail = 0u64;
    let mut swap_total = 0u64;
    let mut swap_free = 0u64;
    if let Ok(meminfo) = std::fs::read_to_string("/proc/meminfo") {
        for line in meminfo.lines() {
            let mut cols = line.split_whitespace();
            let Some(key) = cols.next() else { continue };
            let Ok(val) = cols.next().unwrap_or("0").parse::<u64>() else { continue };
            match key {
                "MemTotal:" => total = val,
                "MemAvailable:" => avail = val,
                "SwapTotal:" => swap_total = val,
                "SwapFree:" => swap_free = val,
                _ => {}
            }
        }
    }
    (total, avail, swap_total, swap_free)
}

/// (total, available, swap_total, swap_free) in kB.
#[cfg(target_os = "macos")]
pub(crate) fn system_memory() -> (u64, u64, u64, u64) {
    let total = run_command_with_fallbacks(&["sysctl"], &["-n", "hw.memsize"])
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0)
        / 1024;
    let page = run_command_with_fallbacks(&["sysctl"], &["-n", "vm.pagesize"])
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(4096);
    // Approximate "available" as free + inactive pages, like MemAvailable.
    let mut avail_pages = 0u64;
    if let Some(vm) = run_command_with_fallbacks(&["vm_stat"], &[]) {
        for line in vm.lines() {
            if line.contains("Pages free") || line.contains("Pages inactive") {
                if let Some(n) = line
                    .split_whitespace()
                    .last()
                    .and_then(|s| s.trim_end_matches('.').parse::<u64>().ok())
                {
                    avail_pages += n;
                }
            }
        }
    }
    (total, avail_pages * page / 1024, 0, 0)
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub(crate) fn system_memory() -> (u64, u64, u64, u64) {
    (0, 0, 0, 0)
}

/// RAM usage of the whole app process tree plus every session's process tree,
/// and system-wide memory pressure for the rail indicator.
// Polled while a memory-usage plugin is enabled; process_table() spawns
// `ps` and blocks, so run off the main thread.
#[tauri::command]
pub(crate) async fn get_memory_stats(app: AppHandle) -> Result<MemoryStats, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        memory_stats_blocking(state.inner())
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) fn memory_stats_blocking(state: &AppState) -> Result<MemoryStats, String> {
    let session_pids: Vec<(String, u32)> = state
        .sessions
        .lock()
        .map_err(|e| e.to_string())?
        .iter()
        .map(|(id, s)| (id.clone(), s.shell_pid))
        .collect();
    let table = process_table();
    let mut children = std::collections::HashMap::<u32, Vec<u32>>::new();
    let mut rss = std::collections::HashMap::<u32, u64>::new();
    for (pid, ppid, r) in table {
        rss.insert(pid, r);
        children.entry(ppid).or_default().push(pid);
    }
    let session_stats = session_pids
        .into_iter()
        .map(|(session_id, pid)| SessionMemory {
            rss_kb: rss_of_tree(pid, &children, &rss),
            session_id,
        })
        .collect();
    let app_rss_kb = rss_of_tree(std::process::id(), &children, &rss);
    let (total_kb, available_kb, swap_total_kb, swap_free_kb) = system_memory();
    Ok(MemoryStats {
        total_kb,
        available_kb,
        swap_total_kb,
        swap_free_kb,
        app_rss_kb,
        sessions: session_stats,
    })
}

#[cfg(test)]
mod process_identity_tests {
    use super::*;

    fn argv(parts: &[&str]) -> Vec<String> {
        parts.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn plain_binary_uses_argv0_basename() {
        assert_eq!(
            process_identity(&argv(&["/usr/local/bin/devin", "-p", "x"])).as_deref(),
            Some("devin")
        );
    }

    #[test]
    fn login_shell_strips_dash() {
        assert_eq!(
            process_identity(&argv(&["-zsh"])).as_deref(),
            Some("zsh")
        );
    }

    #[test]
    fn python_script_resolves_to_script_name() {
        // uv tool script: kernel runs <venv python> <script path>
        assert_eq!(
            process_identity(&argv(&[
                "/home/x/.local/share/uv/tools/mistral-vibe/bin/python",
                "/home/x/.local/bin/vibe",
            ]))
            .as_deref(),
            Some("vibe")
        );
    }

    #[test]
    fn versioned_interpreter_and_script_extension() {
        assert_eq!(
            process_identity(&argv(&["/usr/bin/python3.13", "/x/tool.py"])).as_deref(),
            Some("tool")
        );
        assert_eq!(
            process_identity(&argv(&["node", "/x/cli.js"])).as_deref(),
            Some("cli")
        );
    }

    #[test]
    fn python_module_flag_uses_module_name() {
        assert_eq!(
            process_identity(&argv(&["python", "-m", "http.server"])).as_deref(),
            Some("http.server")
        );
    }

    #[test]
    fn bare_interpreter_stays() {
        assert_eq!(
            process_identity(&argv(&["python3"])).as_deref(),
            Some("python3")
        );
        assert_eq!(
            process_identity(&argv(&["bash", "-c", "echo hi"])).as_deref(),
            Some("bash")
        );
    }

    fn procargs2(exec: &str, args: &[&str], env: &[&str]) -> Vec<u8> {
        let mut buf = (args.len() as i32).to_ne_bytes().to_vec();
        buf.extend_from_slice(exec.as_bytes());
        buf.extend_from_slice(&[0, 0, 0, 0]);
        for s in args.iter().chain(env) {
            buf.extend_from_slice(s.as_bytes());
            buf.push(0);
        }
        buf
    }

    #[test]
    fn procargs2_keeps_tokens_with_spaces() {
        let buf = procargs2(
            "/usr/bin/python3",
            &["python3", "/Users/me/My Tools/bin/vibe", "--x"],
            &["HOME=/Users/me"],
        );
        let parsed = parse_procargs2(&buf).unwrap();
        assert_eq!(parsed, vec!["python3", "/Users/me/My Tools/bin/vibe", "--x"]);
        assert_eq!(process_identity(&parsed).as_deref(), Some("vibe"));
    }

    #[test]
    fn procargs2_rejects_truncated_buffers() {
        assert_eq!(parse_procargs2(&[1, 0]), None);
        assert_eq!(parse_procargs2(&procargs2("/bin/sh", &[], &[])), None);
        let mut short = procargs2("/bin/sh", &["sh", "-c"], &[]);
        short.truncate(short.len() - 4);
        assert_eq!(parse_procargs2(&short), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_reads_own_argv_and_cwd_without_spawning() {
        let pid = std::process::id();
        let argv = macos_argv(pid).expect("own argv");
        assert_eq!(argv.len(), std::env::args().count());
        assert!(process_name(pid).is_some());
        let cwd = process_cwd(pid).expect("own cwd");
        assert_eq!(
            std::fs::canonicalize(cwd).unwrap(),
            std::fs::canonicalize(std::env::current_dir().unwrap()).unwrap()
        );
    }
}

#[cfg(test)]
mod process_table_tests {
    use super::*;

    #[test]
    fn parses_pid_ppid_rss_and_the_whole_command() {
        let t = parse_process_table(
            "  100     1  2048 -zsh\n  200   100 51200 /usr/bin/node /opt/app/server.js --port 80\n  bad line\n  300   200     0 \n",
        );
        assert_eq!(t.len(), 2);
        assert_eq!((t[0].pid, t[0].ppid, t[0].rss_kb, t[0].name.as_str()), (100, 1, 2048, "zsh"));
        assert_eq!(t[1].name, "node");
        assert_eq!(t[1].command, "/usr/bin/node /opt/app/server.js --port 80");
    }

    #[test]
    fn collects_a_root_and_its_descendants_only() {
        let t = parse_process_table("1 0 10 init\n100 1 20 -zsh\n200 100 30 node\n300 200 40 esbuild\n400 1 50 other\n");
        let mut pids: Vec<u32> = descendants(100, &t).iter().map(|p| p.pid).collect();
        pids.sort();
        assert_eq!(pids, vec![100, 200, 300]);
        assert!(descendants(999, &t).is_empty());
    }

    #[test]
    fn names_come_from_argv0() {
        assert_eq!(command_name("/Applications/My App.app/Contents/MacOS/app --x"), "My");
        assert_eq!(command_name("-bash"), "bash");
        assert_eq!(command_name(""), "");
    }

    #[cfg(windows)]
    mod windows_table {
        use super::super::{
            process_table, windows_exe_stem, windows_foreground_process,
        };

        #[test]
        fn exe_stem_lowercases_and_drops_extension() {
            assert_eq!(windows_exe_stem("Devin.EXE"), "devin");
            assert_eq!(windows_exe_stem("pwsh.exe"), "pwsh");
            assert_eq!(windows_exe_stem("node"), "node");
        }

        #[test]
        fn table_contains_own_process_with_rss() {
            let me = std::process::id();
            let entry = process_table().into_iter().find(|(pid, _, _)| *pid == me);
            let (_, _, rss) = entry.expect("own pid missing from the toolhelp table");
            assert!(rss > 0, "own process should report a working set");
        }

        #[test]
        fn idle_process_reports_no_foreground() {
            // The test binary has no children → nothing in the foreground.
            assert_eq!(windows_foreground_process(std::process::id()), None);
        }

        #[test]
        fn foreground_is_the_shells_child() {
            // cmd /c ping → the table shows cmd → ping; ping answers as the
            // foreground process exactly like a unix pgrp leader would.
            let mut child = std::process::Command::new("cmd.exe")
                .args(["/c", "ping", "-n", "30", "127.0.0.1"])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .expect("spawn cmd");
            let shell_pid = child.id();
            let mut found = None;
            for _ in 0..50 {
                if let Some(name) = windows_foreground_process(shell_pid) {
                    found = Some(name);
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            let _ = child.kill();
            let _ = child.wait();
            assert_eq!(found.as_deref(), Some("ping"));
        }

        #[test]
        fn foreground_descends_through_nested_shells() {
            // cmd → cmd → ping: the innermost shell's child is foreground.
            let mut child = std::process::Command::new("cmd.exe")
                .args(["/c", "cmd", "/c", "ping", "-n", "30", "127.0.0.1"])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .expect("spawn cmd");
            let shell_pid = child.id();
            let mut found = None;
            for _ in 0..50 {
                if let Some(name) = windows_foreground_process(shell_pid) {
                    found = Some(name);
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            let _ = child.kill();
            let _ = child.wait();
            assert_eq!(found.as_deref(), Some("ping"));
        }
    }
}

#[cfg(test)]
mod query_tests {
    use super::PtyQuery;

    /// The shapes `TauriBackend.sendQuestions` sends and reads.
    #[test]
    fn questions_and_answers_have_the_shape_the_frontend_uses() {
        let queries: Vec<(PtyQuery, String)> =
            serde_json::from_str(r#"[["cwd","s1"],["process","s2"]]"#).unwrap();
        assert!(matches!(queries[0], (PtyQuery::Cwd, ref id) if id == "s1"));
        assert!(matches!(queries[1], (PtyQuery::Process, ref id) if id == "s2"));
        let answers: Vec<Result<Option<String>, String>> =
            vec![Ok(Some("/a".into())), Ok(None), Err("session not found".into())];
        assert_eq!(
            serde_json::to_string(&answers).unwrap(),
            r#"[{"Ok":"/a"},{"Ok":null},{"Err":"session not found"}]"#
        );
    }
}
