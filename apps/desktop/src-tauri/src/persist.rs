//! Persistence commands and the ~/.axn-term file layout: window state
//! (state.json + backup/quarantine), plugins.yaml, config.yaml, kv.json,
//! keychain entries, and external plugin files.

use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};
use crate::AppState;

#[derive(Default, Serialize, Deserialize)]
pub(crate) struct ShellState {
    pub(crate) windows: Vec<JsonValue>,
}

pub(crate) fn state_dir() -> Result<PathBuf, String> {
    if let Ok(override_dir) = std::env::var("AXN_TERM_STATE_DIR") {
        let path = PathBuf::from(override_dir);
        std::fs::create_dir_all(&path).map_err(|e| e.to_string())?;
        return Ok(path);
    }
    let home = dirs::home_dir().ok_or("could not determine home directory".to_string())?;
    // HMR normally gets its own config/plugins/kv dir. The control window can
    // opt into the real app data when the developer wants a faithful session.
    if crate::devhmr::enabled() && !crate::devhmr::uses_real_state() {
        return Ok(home.join(".axn-term-hmr"));
    }
    Ok(home.join(".axn-term"))
}

pub(crate) fn state_file() -> Result<PathBuf, String> {
    Ok(state_dir()?.join("state.json"))
}

pub(crate) fn backup_file() -> Result<PathBuf, String> {
    Ok(state_dir()?.join("state.json.bak"))
}

/// Move a file that could not be parsed aside as `<name>.failed` — or
/// `<name>.failed.<n>` when that name is taken — so it is kept for diagnosis
/// and never overwrites an earlier quarantined file. Returns the new file
/// name. The hard link fails atomically on an existing name, so a
/// quarantine never clobbers another; where links are unsupported a plain
/// rename to a free name is used.
pub(crate) fn quarantine_file(path: &Path) -> Result<String, String> {
    let mut n = 0u32;
    let target = loop {
        let target = if n == 0 {
            with_suffix(path, ".failed")
        } else {
            with_suffix(path, &format!(".failed.{}", n))
        };
        n += 1;
        match std::fs::hard_link(path, &target) {
            Ok(()) => {
                if let Err(e) = std::fs::remove_file(path) {
                    log::warn!("could not remove quarantined {}: {}", path.display(), e);
                }
                break target;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) if target.symlink_metadata().is_err() => {
                if e.kind() == std::io::ErrorKind::NotFound {
                    return Err(format!("could not quarantine {}: {}", path.display(), e));
                }
                std::fs::rename(path, &target).map_err(|e| {
                    format!("could not quarantine {} as {}: {}", path.display(), target.display(), e)
                })?;
                break target;
            }
            Err(_) => continue,
        }
    };
    sync_parent_dir(path);
    Ok(target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default())
}

/// Read `path`: `Ok(None)` when it does not exist, `Err` for any other I/O
/// error (EMFILE, permissions, …) — callers must not mistake a transient
/// read failure for a missing or corrupt file and write over it. Bytes, not
/// text: invalid UTF-8 is a corrupt file, not a read error.
pub(crate) fn read_optional(path: &Path) -> Result<Option<Vec<u8>>, String> {
    match std::fs::read(path) {
        Ok(raw) => Ok(Some(raw)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("failed to read {}: {}", path.display(), e)),
    }
}

pub(crate) fn legacy_file() -> Result<PathBuf, String> {
    Ok(state_dir()?.join("sessions.json"))
}

pub(crate) fn plugins_file() -> Result<PathBuf, String> {
    Ok(state_dir()?.join("plugins.yaml"))
}

pub(crate) fn config_file() -> Result<PathBuf, String> {
    Ok(state_dir()?.join("config.yaml"))
}

#[derive(Default)]
pub(crate) struct LoadedShellState {
    pub(crate) state: ShellState,
    /// state.json was unreadable and the last-good backup was loaded instead.
    pub(crate) restored_from_backup: bool,
    /// Name of the file the failed state was preserved as, for diagnosis.
    pub(crate) failed_file: Option<String>,
    /// The state came from a parseable state.json — the next save may rotate
    /// it into the backup without parsing it again.
    pub(crate) current_valid: bool,
}

/// Load state.json. A missing file falls through to the legacy
/// sessions.json, then to an empty state. A file that cannot be parsed is
/// quarantined under a unique name and the last-good backup is loaded. Any
/// other I/O error is returned as `Err` without touching a file — callers
/// that save must abort rather than overwrite state they could not read.
pub(crate) fn read_shell_state() -> Result<LoadedShellState, String> {
    let path = state_file()?;
    if let Some(raw) = read_optional(&path)? {
        match serde_json::from_slice(&raw) {
            Ok(state) => return Ok(LoadedShellState {
                state,
                current_valid: true,
                ..Default::default()
            }),
            Err(e) => log::warn!("state.json is corrupt ({}), trying backup", e),
        }

        // Read the backup of the last successfully written state first: an
        // I/O error there aborts before anything is moved.
        let backup = match read_optional(&backup_file()?)? {
            Some(raw) => match serde_json::from_slice::<ShellState>(&raw) {
                Ok(state) => Some(state),
                Err(e) => {
                    log::warn!("state.json.bak is corrupt: {}", e);
                    None
                }
            },
            None => None,
        };
        // Preserve the corrupt file so the user can inspect what could not
        // be loaded; if it cannot be moved aside, fail rather than let the
        // next save overwrite it.
        let failed = quarantine_file(&path)?;
        log::warn!("quarantined corrupt state.json as {}", failed);
        if let Some(state) = backup {
            log::info!("restored state from backup state.json.bak");
            return Ok(LoadedShellState {
                state,
                restored_from_backup: true,
                failed_file: Some(failed),
                current_valid: false,
            });
        }
    }

    if let Some(raw) = read_optional(&legacy_file()?)? {
        match serde_json::from_slice::<JsonValue>(&raw) {
            Ok(mut value) => {
                let mut window = serde_json::json!({
                    "id": "main",
                    "name": "main",
                });
                if let Some(obj) = value.as_object_mut() {
                    for key in ["workspaces", "sessions", "selectedWorkspaceId", "selectedSessionId"] {
                        if let Some(v) = obj.remove(key) {
                            if let Some(w) = window.as_object_mut() {
                                w.insert(key.to_string(), v);
                            }
                        }
                    }
                }
                return Ok(LoadedShellState {
                    state: ShellState { windows: vec![window] },
                    ..Default::default()
                });
            }
            Err(e) => log::warn!("legacy sessions.json is corrupt: {}", e),
        }
    }

    Ok(LoadedShellState::default())
}

/// `<path><suffix>` — sibling temp/backup names (`state.json.tmp`).
pub(crate) fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

/// Create the state dir or a folder in it and close it to other users:
/// terminal output, window state and plugin tokens are in there. A folder
/// from an earlier version is open and gets closed here too.
pub(crate) fn create_private_dir(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(dir)?.permissions().mode();
        if mode & 0o077 != 0 {
            // Not fatal: the files are private on their own.
            if let Err(e) = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(mode & 0o700)) {
                log::warn!("could not make {} private: {}", dir.display(), e);
            }
        }
    }
    Ok(())
}

/// Create/truncate `path` readable by the user only, write `contents` and
/// fsync it.
pub(crate) fn write_synced(path: &Path, contents: &[u8]) -> std::io::Result<()> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(path)?;
    // A temp file left by a crashed write keeps the mode it had.
    #[cfg(unix)]
    file.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
    file.write_all(contents)?;
    file.sync_all()
}

/// The file `path` stands for: itself, or the end of a chain of symbolic
/// links, which need not exist yet (`canonicalize` would fail on that).
fn link_target(path: &Path) -> std::io::Result<PathBuf> {
    let mut target = path.to_path_buf();
    for _ in 0..40 {
        let Ok(next) = std::fs::read_link(&target) else { return Ok(target) };
        target = match target.parent() {
            Some(dir) => dir.join(next),
            None => next,
        };
    }
    Err(std::io::Error::other("too many levels of symbolic links"))
}

/// fsync `path`'s directory so a rename into it survives a crash. Best
/// effort: not every platform/filesystem supports syncing a directory.
pub(crate) fn sync_parent_dir(path: &Path) {
    #[cfg(unix)]
    if let Some(dir) = path.parent() {
        if let Ok(dir) = std::fs::File::open(dir) {
            let _ = dir.sync_all();
        }
    }
    #[cfg(not(unix))]
    let _ = path;
}

/// Replace `path` with `contents` atomically: write and fsync
/// `<path>.tmp`, rename it over `path`, fsync the directory. A crash or
/// failed write leaves the previous file intact — readers (the ~1.5 s
/// config/plugins watchers, kv_get) never see a half-written file.
pub(crate) fn atomic_write(path: &Path, contents: &[u8]) -> Result<(), String> {
    replace_file(path, contents, None)
}

/// `atomic_write` for the files users edit themselves (config.yaml,
/// plugins.yaml): a symbolic link into a dotfiles folder stays a link, and
/// an existing file keeps its mode.
pub(crate) fn atomic_write_user_file(path: &Path, contents: &[u8]) -> Result<(), String> {
    let path = link_target(path).map_err(|e| format!("failed to write {}: {}", path.display(), e))?;
    let permissions = std::fs::metadata(&path).ok().map(|m| m.permissions());
    replace_file(&path, contents, permissions)
}

/// `permissions` of the new file, the user's only when `None`.
fn replace_file(
    path: &Path,
    contents: &[u8],
    permissions: Option<std::fs::Permissions>,
) -> Result<(), String> {
    let tmp = with_suffix(path, ".tmp");
    write_synced(&tmp, contents)
        .and_then(|()| permissions.map_or(Ok(()), |p| std::fs::set_permissions(&tmp, p)))
        .and_then(|()| std::fs::rename(&tmp, path))
        .map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            format!("failed to write {}: {}", path.display(), e)
        })?;
    sync_parent_dir(path);
    Ok(())
}

/// Atomically point `backup` at the current contents of `current`: a hard
/// link (no copy of a multi-MB state file; the inode stays with the backup
/// once `current` is replaced by rename) or, where links are unsupported, a
/// synced copy — staged as `<backup>.tmp` and renamed into place so the
/// backup is never half-written.
pub(crate) fn rotate_backup(current: &Path, backup: &Path) -> std::io::Result<()> {
    let tmp = with_suffix(backup, ".tmp");
    let _ = std::fs::remove_file(&tmp);
    if std::fs::hard_link(current, &tmp).is_err() {
        std::fs::copy(current, &tmp)?;
        std::fs::File::open(&tmp)?.sync_all()?;
    }
    std::fs::rename(&tmp, backup)
}

/// Persist shell_state durably: write and fsync state.json.tmp, rotate the
/// current state.json into state.json.bak (the last known-good backup),
/// rename the temp file into place and fsync the directory. A failure
/// before the rename leaves both state.json and the backup untouched, so
/// the previous good state always survives a failed save.
///
/// `current_valid` says state.json was just parsed successfully (see
/// `LoadedShellState::current_valid`); otherwise it is parsed here — only a
/// still-valid state.json is rotated, never poisoning the backup with a
/// corrupt file.
pub(crate) fn write_shell_state(shell_state: &ShellState, current_valid: bool) -> Result<(), String> {
    let path = state_file()?;
    let json = serde_json::to_string_pretty(shell_state).map_err(|e| e.to_string())?;
    let tmp = with_suffix(&path, ".tmp");
    write_synced(&tmp, json.as_bytes())
        .map_err(|e| format!("failed to write {}: {}", tmp.display(), e))?;
    let still_valid = current_valid
        || std::fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<ShellState>(&raw).ok())
            .is_some();
    if still_valid && path.exists() {
        let backup = backup_file()?;
        if let Err(e) = rotate_backup(&path, &backup) {
            log::warn!("could not rotate state backup {:?}: {}", backup, e);
        }
    }
    std::fs::rename(&tmp, &path).map_err(|e| {
        format!("failed to rename {} -> {}: {}", tmp.display(), path.display(), e)
    })?;
    sync_parent_dir(&path);
    Ok(())
}


// ---- Session output (scrollback) --------------------------------------
//
// Retained output is up to 200k chars per session. It used to sit inline in
// state.json, so every save — a progress tick included — rewrote all of it.
// It now lives in one file per session under `scrollback/`, written only
// when the frontend hands that session's output over; state.json carries
// none of it.

/// Folder for per-session output files: `<state dir>/scrollback`.
pub(crate) fn output_dir() -> Result<PathBuf, String> {
    Ok(state_dir()?.join("scrollback"))
}

/// File name for a session's output. Ids the app generates (UUIDs, PTY ids)
/// are used as they are; anything else — upper case (case-insensitive file
/// systems), separators, dots, very short names (`nul`, `con`) or very long
/// ones — is hex-encoded behind a `~`, which no plain name contains, so two
/// ids never share a file.
pub(crate) fn output_file_name(session_id: &str) -> String {
    let plain = (5..=96).contains(&session_id.len())
        && session_id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_');
    if plain {
        return format!("{}.txt", session_id);
    }
    let hex: String = session_id.bytes().map(|b| format!("{:02x}", b)).collect();
    format!("~{}.txt", hex)
}

/// A session's saved output: `None` when it has no file. An unreadable file
/// is logged and treated as no output — it must not fail the window load,
/// which would make the frontend start from an empty window.
fn read_session_output(dir: &Path, session_id: &str) -> Option<String> {
    let path = dir.join(output_file_name(session_id));
    match std::fs::read(&path) {
        Ok(bytes) => Some(String::from_utf8_lossy(&bytes).into_owned()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => {
            log::warn!("could not read session output {}: {}", path.display(), e);
            None
        }
    }
}

/// Replace a session's output file atomically (temp file + fsync + rename);
/// the caller syncs the directory once after all files of a save.
fn write_session_output(dir: &Path, session_id: &str, output: &str) -> Result<(), String> {
    let path = dir.join(output_file_name(session_id));
    let tmp = with_suffix(&path, ".tmp");
    write_synced(&tmp, output.as_bytes())
        .and_then(|()| std::fs::rename(&tmp, &path))
        .map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            format!("failed to write {}: {}", path.display(), e)
        })
}

fn sessions_of(window: &JsonValue) -> impl Iterator<Item = &JsonValue> {
    window
        .get("sessions")
        .and_then(|s| s.as_array())
        .into_iter()
        .flatten()
}

fn sessions_of_mut(window: &mut JsonValue) -> impl Iterator<Item = &mut JsonValue> {
    window
        .get_mut("sessions")
        .and_then(|s| s.as_array_mut())
        .into_iter()
        .flatten()
}

fn session_id(session: &JsonValue) -> Option<&str> {
    session.get("id").and_then(|v| v.as_str())
}

/// Output a session record carries inline — state files written before
/// output moved out, or a caller that still sends it that way.
fn inline_output(session: &JsonValue) -> Option<&str> {
    session
        .get("output")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
}

/// Give every session of `windows` its output back as an `output` string:
/// its file when there is one, else what the record still carries inline
/// (a state file from before the split), else empty.
pub(crate) fn inline_session_outputs(windows: &mut [JsonValue]) -> Result<(), String> {
    let dir = output_dir()?;
    for window in windows {
        for session in sessions_of_mut(window) {
            let Some(id) = session_id(session).map(str::to_string) else { continue };
            let output = read_session_output(&dir, &id)
                .or_else(|| inline_output(session).map(str::to_string))
                .unwrap_or_default();
            if let Some(obj) = session.as_object_mut() {
                obj.insert("output".to_string(), JsonValue::String(output));
            }
        }
    }
    Ok(())
}

/// Delete output files whose session is in no window any more (closed
/// sessions, removed windows) and temp files a crashed write left behind.
/// Best effort: a leftover file costs disk space, nothing else.
fn prune_session_outputs(dir: &Path, windows: &[JsonValue]) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let live: std::collections::HashSet<String> = windows
        .iter()
        .flat_map(sessions_of)
        .filter_map(session_id)
        .map(output_file_name)
        .collect();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let stale = name.ends_with(".txt.tmp") || (name.ends_with(".txt") && !live.contains(&name));
        if stale {
            if let Err(e) = std::fs::remove_file(entry.path()) {
                log::warn!("could not remove session output {}: {}", name, e);
            }
        }
    }
}

/// Write `windows` as the new state.json, with session output kept beside
/// it instead of in it:
///
/// 1. output a record of the previous state.json still carries inline (a
///    file from before the split) is moved into that session's file, unless
///    the session is gone or already has one — nothing is lost on upgrade;
/// 2. `outputs` (session id → text, sessions of `window_id` only) and any
///    output the new records carry inline replace those sessions' files;
/// 3. state.json is written without any output (atomic, backup rotated —
///    see `write_shell_state`);
/// 4. files of sessions that are in no window any more are deleted.
///
/// Output files go first: if one cannot be written the save fails before
/// state.json is touched, so a state without its output never replaces one
/// that still has it. Output of other windows is never read or rewritten.
fn commit_shell_state(
    previous: LoadedShellState,
    mut windows: Vec<JsonValue>,
    window_id: Option<&str>,
    outputs: &std::collections::HashMap<String, String>,
) -> Result<(), String> {
    let dir = output_dir()?;
    let live: std::collections::HashSet<String> = windows
        .iter()
        .flat_map(sessions_of)
        .filter_map(session_id)
        .map(str::to_string)
        .collect();

    // What to write: session id → text. The saving window's sessions take
    // what the frontend sent; everything else only ever gains a file from
    // output still inline in the previous state.json.
    let mut writes: Vec<(String, &str)> = Vec::new();
    let mut explicit: std::collections::HashSet<&str> = std::collections::HashSet::new();
    let target = window_id.map(|id| JsonValue::String(id.to_string()));
    let saving = windows
        .iter()
        .filter(|w| target.is_some() && w.get("id") == target.as_ref());
    for session in saving.flat_map(sessions_of) {
        let Some(id) = session_id(session) else { continue };
        let text = outputs.get(id).map(String::as_str).or_else(|| inline_output(session));
        if let Some(text) = text {
            if explicit.insert(id) {
                writes.push((id.to_string(), text));
            }
        }
    }
    for session in previous.state.windows.iter().flat_map(sessions_of) {
        let (Some(id), Some(text)) = (session_id(session), inline_output(session)) else { continue };
        if live.contains(id)
            && !explicit.contains(id)
            && !dir.join(output_file_name(id)).exists()
            && explicit.insert(id)
        {
            writes.push((id.to_string(), text));
        }
    }

    if !writes.is_empty() {
        create_private_dir(&dir)
            .map_err(|e| format!("failed to create {}: {}", dir.display(), e))?;
        for (id, text) in &writes {
            write_session_output(&dir, id, text)?;
        }
        // One directory sync for all renames of this save.
        sync_parent_dir(&dir.join("_"));
    }

    for session in windows.iter_mut().flat_map(sessions_of_mut) {
        if let Some(obj) = session.as_object_mut() {
            obj.remove("output");
        }
    }
    let shell_state = ShellState { windows };
    write_shell_state(&shell_state, previous.current_valid)?;
    prune_session_outputs(&dir, &shell_state.windows);
    Ok(())
}

// Restoring a window reads its state and up to 200k chars of output per
// session — off the main thread.
#[tauri::command]
pub(crate) async fn load_window_state(
    app: AppHandle,
    window_id: String,
) -> Result<Option<JsonValue>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        load_window_state_blocking(state.inner(), window_id)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) fn load_window_state_blocking(
    state: &AppState,
    window_id: String,
) -> Result<Option<JsonValue>, String> {
    let _guard = state.state_file_lock.lock().map_err(|e| e.to_string())?;
    // Isolated axn-term-hmr never touches disk — its window state lives in
    // memory for the process lifetime. Real-state HMR follows the normal
    // persisted path below.
    if crate::devhmr::enabled() && !crate::devhmr::uses_real_state() {
        let mem = state.mem_shell_state.lock().map_err(|e| e.to_string())?;
        let target = JsonValue::String(window_id);
        return Ok(mem
            .windows
            .iter()
            .find(|w| w.get("id") == Some(&target))
            .cloned());
    }
    let loaded = read_shell_state().map_err(|e| {
        log::error!("load_window_state read error: {}", e);
        e
    })?;
    let target = JsonValue::String(window_id);
    let mut window = loaded
        .state
        .windows
        .into_iter()
        .find(|w| w.get("id") == Some(&target));
    // The frontend gets each session with its output, wherever it is kept.
    if let Some(window) = window.as_mut() {
        inline_session_outputs(std::slice::from_mut(window))?;
    }
    // When the backup was loaded, tell the frontend so it can surface a
    // notice and point at the preserved failed file.
    if loaded.restored_from_backup {
        if let Some(obj) = window.as_mut().and_then(|w| w.as_object_mut()) {
            obj.insert("restoredFromBackup".to_string(), JsonValue::Bool(true));
            if let Some(failed) = &loaded.failed_file {
                obj.insert(
                    "failedStateFile".to_string(),
                    JsonValue::String(failed.clone()),
                );
            }
        }
    }
    Ok(window)
}

// Runs on the frontend's dirty-state flush, off the main thread. `outputs`
// holds the output of the sessions whose output is to be written with this
// save (session id → text) — absent on ordinary saves, which leave every
// output file alone.
#[tauri::command]
pub(crate) async fn save_window_state(
    app: AppHandle,
    window_id: String,
    window_state: JsonValue,
    outputs: Option<std::collections::HashMap<String, String>>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        save_window_state_blocking(state.inner(), window_id, window_state, outputs.unwrap_or_default())
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) fn save_window_state_blocking(
    state: &AppState,
    window_id: String,
    mut window_state: JsonValue,
    outputs: std::collections::HashMap<String, String>,
) -> Result<(), String> {
    let _guard = state.state_file_lock.lock().map_err(|e| e.to_string())?;

    if let Some(obj) = window_state.as_object_mut() {
        obj.insert("id".to_string(), JsonValue::String(window_id.clone()));
    }
    if crate::devhmr::enabled() && !crate::devhmr::uses_real_state() {
        let mut mem = state.mem_shell_state.lock().map_err(|e| e.to_string())?;
        // No files in this mode: output stays inline in the in-memory
        // record. A save without a session's output keeps what was there.
        for session in sessions_of_mut(&mut window_state) {
            let Some(id) = session_id(session).map(str::to_string) else { continue };
            let output = outputs.get(&id).cloned().or_else(|| {
                if inline_output(session).is_some() {
                    return None; // sent inline — keep as is
                }
                mem.windows
                    .iter()
                    .flat_map(sessions_of)
                    .find(|s| session_id(s) == Some(id.as_str()))
                    .and_then(inline_output)
                    .map(str::to_string)
            });
            if let (Some(output), Some(obj)) = (output, session.as_object_mut()) {
                obj.insert("output".to_string(), JsonValue::String(output));
            }
        }
        let target = JsonValue::String(window_id);
        mem.windows.retain(|w| w.get("id") != Some(&target));
        mem.windows.push(window_state);
        return Ok(());
    }

    if let Some(obj) = window_state.as_object_mut() {
        // Backup-restore markers are load-time diagnostics, never persisted.
        obj.remove("restoredFromBackup");
        obj.remove("failedStateFile");
    }

    let dir = state_dir().map_err(|e| {
        log::error!("save_window_state state_dir error: {}", e);
        e
    })?;
    if let Err(e) = create_private_dir(&dir) {
        log::error!("save_window_state create_dir_all error: {}", e);
        return Err(e.to_string());
    }

    // A failed read must abort the save: merging into an empty or older
    // state would drop or roll back the other windows.
    let loaded = read_shell_state().map_err(|e| {
        log::error!("save_window_state read error: {}", e);
        e
    })?;
    // Other windows' records are carried over as they are on disk; only
    // this window's is replaced.
    let target = JsonValue::String(window_id.clone());
    let mut windows: Vec<JsonValue> = loaded
        .state
        .windows
        .iter()
        .filter(|w| w.get("id") != Some(&target))
        .cloned()
        .collect();
    windows.push(window_state);

    if let Err(e) = commit_shell_state(loaded, windows, Some(&window_id), &outputs) {
        log::error!("save_window_state write error: {}", e);
        return Err(e);
    }
    Ok(())
}

pub(crate) fn delete_window_state_sync(state: &AppState, window_id: &str) -> Result<(), String> {
    let _guard = state.state_file_lock.lock().map_err(|e| e.to_string())?;
    if crate::devhmr::enabled() && !crate::devhmr::uses_real_state() {
        let mut mem = state.mem_shell_state.lock().map_err(|e| e.to_string())?;
        let target = JsonValue::String(window_id.to_string());
        mem.windows.retain(|w| w.get("id") != Some(&target));
        return Ok(());
    }
    let dir = state_dir().map_err(|e| {
        log::error!("delete_window_state state_dir error: {}", e);
        e
    })?;
    if let Err(e) = create_private_dir(&dir) {
        log::error!("delete_window_state create_dir_all error: {}", e);
        return Err(e.to_string());
    }

    // A failed read must abort the save: merging into an empty or older
    // state would drop or roll back the other windows.
    let loaded = read_shell_state().map_err(|e| {
        log::error!("delete_window_state read error: {}", e);
        e
    })?;
    let target = JsonValue::String(window_id.to_string());
    let windows: Vec<JsonValue> = loaded
        .state
        .windows
        .iter()
        .filter(|w| w.get("id") != Some(&target))
        .cloned()
        .collect();

    if let Err(e) = commit_shell_state(loaded, windows, None, &std::collections::HashMap::new()) {
        log::error!("delete_window_state write error: {}", e);
        return Err(e);
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn delete_window_state(app: AppHandle, window_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        delete_window_state_sync(state.inner(), &window_id)
    })
    .await
    .map_err(|e| e.to_string())?
}


#[tauri::command]
pub(crate) fn read_plugins() -> Result<Option<String>, String> {
    let path = plugins_file()?;
    if !path.is_file() {
        return Ok(None);
    }
    match std::fs::read_to_string(&path) {
        Ok(raw) => Ok(Some(raw)),
        Err(e) => {
            // Not louder: the file is read again every 1.5 s.
            log::debug!("read_plugins error for {:?}: {}", path, e);
            Err(e.to_string())
        }
    }
}

pub(crate) fn external_plugins_dir() -> Result<PathBuf, String> {
    Ok(state_dir()?.join("plugins"))
}

#[tauri::command]
pub(crate) fn list_external_plugins() -> Result<Vec<String>, String> {
    let dir = external_plugins_dir()?;
    let mut names = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for entry in rd.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) == Some("mjs") {
                if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                    names.push(name.to_string());
                }
            }
        }
    }
    names.sort();
    Ok(names)
}

#[tauri::command]
pub(crate) fn read_external_plugin(name: String) -> Result<String, String> {
    if name.is_empty() || name.contains('/') || name.contains('\\') || name.contains("..") {
        return Err("invalid plugin file name".to_string());
    }
    let path = external_plugins_dir()?.join(&name);
    std::fs::read_to_string(&path).map_err(|e| e.to_string())
}

pub(crate) fn valid_plugin_segment(s: &str) -> bool {
    !s.is_empty() && !s.contains('/') && !s.contains('\\') && s != ".." && s != "."
}

/// Sandboxed plugin packages: directories under plugins/ containing a
/// plugin.json manifest (plus plugin.mjs logic and an optional index.html
/// view). Returns directory names only.
#[tauri::command]
pub(crate) fn list_external_plugin_dirs() -> Result<Vec<String>, String> {
    let dir = external_plugins_dir()?;
    let mut names = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for entry in rd.flatten() {
            let path = entry.path();
            if path.is_dir() && path.join("plugin.json").is_file() {
                if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                    names.push(name.to_string());
                }
            }
        }
    }
    names.sort();
    Ok(names)
}

#[tauri::command]
pub(crate) fn read_external_plugin_file(dir: String, name: String) -> Result<String, String> {
    if !valid_plugin_segment(&dir) || !valid_plugin_segment(&name) {
        return Err("invalid plugin path".to_string());
    }
    let path = external_plugins_dir()?.join(&dir).join(&name);
    std::fs::read_to_string(&path).map_err(|e| e.to_string())
}


/// Folder for user themes: `<state dir>/themes` (`~/.axn-term/themes`).
pub(crate) fn user_themes_dir() -> Result<PathBuf, String> {
    Ok(state_dir()?.join("themes"))
}

/// Largest theme file read — a theme is a few KB; anything bigger is not one.
const MAX_THEME_FILE_BYTES: u64 = 256 * 1024;

#[derive(Serialize)]
pub(crate) struct ThemeFile {
    name: String,
    content: String,
}

/// User theme files: every `*.yaml`/`*.yml`/`*.json` directly in the themes
/// folder, sorted by name, with their text. A missing folder is no themes;
/// unreadable or oversized files are skipped.
#[tauri::command]
pub(crate) fn list_user_themes() -> Result<Vec<ThemeFile>, String> {
    let dir = user_themes_dir()?;
    let mut files = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for entry in rd.flatten() {
            let path = entry.path();
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.to_ascii_lowercase());
            if !matches!(ext.as_deref(), Some("yaml" | "yml" | "json")) || !path.is_file() {
                continue;
            }
            if entry.metadata().map(|m| m.len() > MAX_THEME_FILE_BYTES).unwrap_or(true) {
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()).map(str::to_string) else {
                continue;
            };
            if let Ok(content) = std::fs::read_to_string(&path) {
                files.push(ThemeFile { name, content });
            }
        }
    }
    files.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(files)
}

#[tauri::command]
pub(crate) fn write_plugins(content: String) -> Result<(), String> {
    let dir = state_dir().map_err(|e| {
        log::error!("write_plugins state_dir error: {}", e);
        e
    })?;
    if let Err(e) = create_private_dir(&dir) {
        log::error!("write_plugins create_dir_all error: {}", e);
        return Err(e.to_string());
    }
    let path = plugins_file()?;
    if let Err(e) = atomic_write_user_file(&path, content.as_bytes()) {
        log::error!("write_plugins write error: {}", e);
        return Err(e);
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn read_config() -> Result<Option<String>, String> {
    let path = config_file()?;
    if !path.is_file() {
        return Ok(None);
    }
    match std::fs::read_to_string(&path) {
        Ok(raw) => Ok(Some(raw)),
        Err(e) => {
            // Not louder: the file is read again every 1.5 s.
            log::debug!("read_config error for {:?}: {}", path, e);
            Err(e.to_string())
        }
    }
}


#[tauri::command]
pub(crate) fn write_config(content: String) -> Result<(), String> {
    let dir = state_dir().map_err(|e| {
        log::error!("write_config state_dir error: {}", e);
        e
    })?;
    if let Err(e) = create_private_dir(&dir) {
        log::error!("write_config create_dir_all error: {}", e);
        return Err(e.to_string());
    }
    let path = config_file()?;
    if let Err(e) = atomic_write_user_file(&path, content.as_bytes()) {
        log::error!("write_config write error: {}", e);
        return Err(e);
    }
    Ok(())
}

pub(crate) fn kv_file() -> Result<PathBuf, String> {
    Ok(state_dir()?.join("kv.json"))
}

/// Load kv.json. A missing file is an empty store; a file that does not
/// hold a JSON object is quarantined under a unique name (kept for
/// diagnosis) and treated as empty. Any other I/O error is returned, so
/// `kv_set` never writes a store it could not read over the real one.
pub(crate) fn read_kv_store() -> Result<serde_json::Map<String, JsonValue>, String> {
    let path = kv_file()?;
    let Some(raw) = read_optional(&path)? else {
        return Ok(serde_json::Map::new());
    };
    match serde_json::from_slice::<JsonValue>(&raw) {
        Ok(JsonValue::Object(map)) => Ok(map),
        parsed => {
            let reason = match parsed {
                Err(e) => e.to_string(),
                Ok(_) => "not a JSON object".to_string(),
            };
            let failed = quarantine_file(&path)?;
            log::warn!("kv.json is corrupt ({}), quarantined as {}", reason, failed);
            Ok(serde_json::Map::new())
        }
    }
}

pub(crate) fn write_kv_store(store: &serde_json::Map<String, JsonValue>) -> Result<(), String> {
    let dir = state_dir()?;
    create_private_dir(&dir).map_err(|e| e.to_string())?;
    let json = serde_json::to_string(store).map_err(|e| e.to_string())?;
    atomic_write(&kv_file()?, json.as_bytes())
}


#[tauri::command]
pub(crate) fn kv_get(key: String) -> Result<Option<String>, String> {
    Ok(read_kv_store()?
        .get(&key)
        .and_then(|v| v.as_str().map(|s| s.to_string())))
}

#[tauri::command]
pub(crate) fn kv_set(key: String, value: Option<String>) -> Result<(), String> {
    let mut store = read_kv_store()?;
    match value {
        Some(v) => {
            store.insert(key, JsonValue::String(v));
        }
        None => {
            store.remove(&key);
        }
    }
    write_kv_store(&store)
}

/// OS-keychain backed secret store (macOS Keychain, Windows Credential
/// Manager, Linux Secret Service) — used for the remote-auth refresh token.
pub(crate) const SECURE_SERVICE: &str = "dev.axn-term.axn-term";

#[tauri::command]
pub(crate) fn secure_get(key: String) -> Result<Option<String>, String> {
    let entry = keyring::Entry::new(SECURE_SERVICE, &key).map_err(|e| e.to_string())?;
    match entry.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}


#[tauri::command]
pub(crate) fn secure_set(key: String, value: Option<String>) -> Result<(), String> {
    let entry = keyring::Entry::new(SECURE_SERVICE, &key).map_err(|e| e.to_string())?;
    match value {
        Some(v) => entry.set_password(&v).map_err(|e| e.to_string()),
        None => match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        },
    }
}

#[cfg(test)]
mod state_backup_tests {
    use super::*;

    /// AXN_TERM_STATE_DIR is process-global: tests that set it hold this
    /// lock so they never run against each other's directory.
    static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// A fresh temp dir set as the state dir; the guard serializes callers.
    fn temp_state_dir(tag: &str) -> (std::sync::MutexGuard<'static, ()>, PathBuf) {
        let guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = std::env::temp_dir().join(format!(
            "axn-term-{}-test-{}-{}",
            tag,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        std::env::set_var("AXN_TERM_STATE_DIR", &dir);
        (guard, dir)
    }

    /// Exercises the whole backup/fallback lifecycle in one test — the
    /// AXN_TERM_STATE_DIR env override is process-global, so these steps must
    /// not run in parallel with other state tests.
    #[test]
    fn corrupt_state_falls_back_to_last_good_backup() {
        let (_guard, dir) = temp_state_dir("state");

        let state_file = dir.join("state.json");
        let backup = dir.join("state.json.bak");
        let failed = dir.join("state.json.failed");

        let v1 = ShellState {
            windows: vec![serde_json::json!({"id": "main", "sessions": [{"id": "s1"}]})],
        };
        write_shell_state(&v1, false).unwrap();
        assert!(state_file.exists());
        assert!(!backup.exists(), "no backup before the second save");

        let v2 = ShellState {
            windows: vec![serde_json::json!({"id": "main", "sessions": [{"id": "s2"}]})],
        };
        write_shell_state(&v2, false).unwrap();
        let session_in = |path: &Path| -> JsonValue {
            let raw = std::fs::read_to_string(path).unwrap();
            serde_json::from_str::<JsonValue>(&raw).unwrap()["windows"][0]["sessions"][0]["id"]
                .clone()
        };
        assert_eq!(session_in(&backup), serde_json::json!("s1"), "backup holds the previous state");
        assert_eq!(session_in(&state_file), serde_json::json!("s2"));
        assert!(!dir.join("state.json.tmp").exists());
        assert!(!dir.join("state.json.bak.tmp").exists());

        // A save that cannot write its temp file fails without touching
        // state.json or the backup.
        std::fs::create_dir(dir.join("state.json.tmp")).unwrap();
        let v3 = ShellState {
            windows: vec![serde_json::json!({"id": "main", "sessions": [{"id": "s3"}]})],
        };
        assert!(write_shell_state(&v3, true).is_err());
        assert_eq!(session_in(&state_file), serde_json::json!("s2"), "failed save kept the state");
        assert_eq!(session_in(&backup), serde_json::json!("s1"), "failed save kept the backup");
        std::fs::remove_dir(dir.join("state.json.tmp")).unwrap();

        // A corrupt state.json is replaced but never rotated into the backup.
        std::fs::write(&state_file, "{ corrupt").unwrap();
        write_shell_state(&v3, false).unwrap();
        assert_eq!(session_in(&backup), serde_json::json!("s1"), "corrupt file not rotated");
        assert_eq!(session_in(&state_file), serde_json::json!("s3"));
        write_shell_state(&v2, true).unwrap();
        assert_eq!(session_in(&backup), serde_json::json!("s3"));

        // A failed/corrupt current state is quarantined and the backup loads.
        std::fs::write(&state_file, "{ not json").unwrap();
        let loaded = read_shell_state().unwrap();
        assert!(loaded.restored_from_backup);
        assert_eq!(loaded.failed_file.as_deref(), Some("state.json.failed"));
        assert_eq!(
            loaded.state.windows[0]["sessions"][0]["id"],
            serde_json::json!("s3"),
            "backup contains the last good state, not the failed one"
        );
        assert!(failed.exists(), "failed attempt preserved for diagnosis");
        assert_eq!(
            std::fs::read_to_string(&failed).unwrap(),
            "{ not json"
        );
        assert!(!state_file.exists(), "corrupt file was quarantined");

        // With no backup either, the read falls through to a default state.
        // The second corrupt file gets its own name — the first is kept.
        std::fs::write(&state_file, "still broken").unwrap();
        std::fs::remove_file(&backup).unwrap();
        let loaded = read_shell_state().unwrap();
        assert!(!loaded.restored_from_backup);
        assert!(loaded.state.windows.is_empty());
        assert_eq!(std::fs::read_to_string(&failed).unwrap(), "{ not json");
        assert_eq!(
            std::fs::read_to_string(dir.join("state.json.failed.1")).unwrap(),
            "still broken"
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn state_read_error_aborts_save_without_touching_files() {
        let (_guard, dir) = temp_state_dir("state-io");
        let app = crate::AppState::new(false);
        let state_file = dir.join("state.json");

        save_window_state_blocking(&app, "a".into(), serde_json::json!({"n": 1}), Default::default()).unwrap();
        save_window_state_blocking(&app, "b".into(), serde_json::json!({"n": 2}), Default::default()).unwrap();
        let good = std::fs::read_to_string(&state_file).unwrap();

        // Simulate an I/O error that is not NotFound (EMFILE, EACCES, …):
        // state.json is moved aside and a directory sits in its place.
        let saved = dir.join("state.json.saved");
        std::fs::rename(&state_file, &saved).unwrap();
        std::fs::create_dir(&state_file).unwrap();

        assert!(read_shell_state().is_err());
        assert!(load_window_state_blocking(&app, "a".into()).is_err());
        assert!(
            save_window_state_blocking(&app, "a".into(), serde_json::json!({"n": 3}), Default::default()).is_err(),
            "a save must not merge into a state it could not read"
        );
        assert!(delete_window_state_sync(&app, "b").is_err());
        assert!(state_file.is_dir(), "nothing written over the unreadable state");
        assert!(!dir.join("state.json.failed").exists(), "an I/O error is not corruption");

        // Once readable again, both windows are still there.
        std::fs::remove_dir(&state_file).unwrap();
        std::fs::rename(&saved, &state_file).unwrap();
        assert_eq!(std::fs::read_to_string(&state_file).unwrap(), good);
        assert_eq!(
            load_window_state_blocking(&app, "b".into()).unwrap().unwrap()["n"],
            serde_json::json!(2)
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    fn outputs(pairs: &[(&str, &str)]) -> std::collections::HashMap<String, String> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    fn no_outputs() -> std::collections::HashMap<String, String> {
        std::collections::HashMap::new()
    }

    /// `output` of session `i` as `load_window_state` hands it to the frontend.
    fn loaded_output(app: &crate::AppState, window: &str, i: usize) -> String {
        load_window_state_blocking(app, window.into()).unwrap().unwrap()["sessions"][i]["output"]
            .as_str()
            .expect("every loaded session has an output string")
            .to_string()
    }

    fn state_json(dir: &Path) -> JsonValue {
        serde_json::from_str(&std::fs::read_to_string(dir.join("state.json")).unwrap()).unwrap()
    }

    fn scrollback_files(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir.join("scrollback"))
            .map(|rd| rd.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect())
            .unwrap_or_default();
        names.sort();
        names
    }

    #[test]
    fn session_output_is_kept_in_files_beside_the_state() {
        let (_guard, dir) = temp_state_dir("scrollback");
        let app = crate::AppState::new(false);
        let window = |sessions: JsonValue| serde_json::json!({"sessions": sessions, "n": 1});

        // A save that hands output over writes one file per session and
        // keeps it out of state.json.
        save_window_state_blocking(
            &app,
            "main".into(),
            window(serde_json::json!([
                {"id": "sess-1", "name": "one", "output": ""},
                {"id": "sess-2", "name": "two", "output": ""},
                {"id": "sess-3", "name": "three", "output": ""},
            ])),
            outputs(&[("sess-1", "first\n"), ("sess-2", "second\n"), ("other-window", "x")]),
        )
        .unwrap();
        assert_eq!(scrollback_files(&dir), ["sess-1.txt", "sess-2.txt"]);
        assert_eq!(std::fs::read_to_string(dir.join("scrollback/sess-1.txt")).unwrap(), "first\n");
        let on_disk = state_json(&dir);
        assert_eq!(on_disk["windows"][0]["sessions"][0]["name"], "one");
        assert!(
            !std::fs::read_to_string(dir.join("state.json")).unwrap().contains("output"),
            "state.json carries no output"
        );
        assert_eq!(loaded_output(&app, "main", 0), "first\n");
        assert_eq!(loaded_output(&app, "main", 1), "second\n");
        assert_eq!(loaded_output(&app, "main", 2), "", "a session without a file has no output");

        // An ordinary save leaves every output file alone: a marker put in
        // the file behind the app's back is still there afterwards.
        std::fs::write(dir.join("scrollback/sess-1.txt"), "untouched").unwrap();
        std::fs::write(dir.join("scrollback/sess-9.txt.tmp"), "crashed write").unwrap();
        save_window_state_blocking(
            &app,
            "main".into(),
            window(serde_json::json!([
                {"id": "sess-1", "name": "renamed", "output": ""},
                {"id": "sess-2", "name": "two", "output": ""},
            ])),
            no_outputs(),
        )
        .unwrap();
        assert_eq!(state_json(&dir)["windows"][0]["sessions"][0]["name"], "renamed");
        assert_eq!(loaded_output(&app, "main", 0), "untouched");
        assert_eq!(loaded_output(&app, "main", 1), "second\n");
        assert_eq!(scrollback_files(&dir), ["sess-1.txt", "sess-2.txt"], "leftover temp file removed");

        // Only the session whose output is handed over is rewritten.
        save_window_state_blocking(
            &app,
            "main".into(),
            window(serde_json::json!([{"id": "sess-1"}, {"id": "sess-2"}])),
            outputs(&[("sess-2", "second\nmore\n")]),
        )
        .unwrap();
        assert_eq!(loaded_output(&app, "main", 0), "untouched");
        assert_eq!(loaded_output(&app, "main", 1), "second\nmore\n");

        // Closing a session removes its file with the save that drops it.
        save_window_state_blocking(
            &app,
            "main".into(),
            window(serde_json::json!([{"id": "sess-2"}])),
            no_outputs(),
        )
        .unwrap();
        assert_eq!(scrollback_files(&dir), ["sess-2.txt"]);

        // The backup fallback restores the output too: it never was in
        // state.json, so a corrupt state file cannot take it along.
        std::fs::write(dir.join("state.json"), "{ corrupt").unwrap();
        let restored = load_window_state_blocking(&app, "main".into()).unwrap().unwrap();
        assert_eq!(restored["restoredFromBackup"], true);
        let sessions = restored["sessions"].as_array().unwrap();
        let s2 = sessions.iter().find(|s| s["id"] == "sess-2").unwrap();
        assert_eq!(s2["output"], "second\nmore\n");

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn inline_output_of_an_older_state_file_is_migrated() {
        let (_guard, dir) = temp_state_dir("scrollback-migrate");
        let app = crate::AppState::new(false);
        let legacy = serde_json::json!({"windows": [
            {"id": "main", "sessions": [
                {"id": "sess-1", "name": "one", "output": "old one\n"},
                {"id": "sess-2", "name": "two", "output": "old two\n"},
                {"id": "sess-3", "name": "three", "output": ""},
                {"id": "sess-4", "name": "four", "output": "closed before the first save\n"},
            ]},
            {"id": "second", "sessions": [{"id": "sess-5", "output": "other window\n"}]},
        ]});
        std::fs::write(dir.join("state.json"), serde_json::to_string(&legacy).unwrap()).unwrap();

        // Before any save the old file loads as it always did.
        assert_eq!(loaded_output(&app, "main", 0), "old one\n");
        assert_eq!(loaded_output(&app, "second", 0), "other window\n");
        assert!(!dir.join("scrollback").exists(), "loading writes nothing");

        // The first save — an ordinary one, with new output for one session
        // only — moves all inline output into files, the other window's
        // included, and writes state.json without it.
        save_window_state_blocking(
            &app,
            "main".into(),
            serde_json::json!({"sessions": [
                {"id": "sess-1", "name": "one", "output": ""},
                {"id": "sess-2", "name": "two", "output": ""},
                {"id": "sess-3", "name": "three", "output": ""},
            ]}),
            outputs(&[("sess-2", "old two\nand new\n")]),
        )
        .unwrap();
        assert_eq!(scrollback_files(&dir), ["sess-1.txt", "sess-2.txt", "sess-5.txt"]);
        assert!(!std::fs::read_to_string(dir.join("state.json")).unwrap().contains("output"));
        assert_eq!(loaded_output(&app, "main", 0), "old one\n");
        assert_eq!(loaded_output(&app, "main", 1), "old two\nand new\n", "newer output wins over inline");
        assert_eq!(loaded_output(&app, "main", 2), "");
        assert_eq!(loaded_output(&app, "second", 0), "other window\n");
        // The backup is the untouched old file — a downgrade path.
        let backup: JsonValue =
            serde_json::from_str(&std::fs::read_to_string(dir.join("state.json.bak")).unwrap()).unwrap();
        assert_eq!(backup, legacy);

        // A file always wins over inline output: after a crash between the
        // output files and state.json, the older inline text must not
        // overwrite the newer file on the next save of another window.
        std::fs::write(dir.join("state.json"), serde_json::to_string(&legacy).unwrap()).unwrap();
        assert_eq!(loaded_output(&app, "main", 1), "old two\nand new\n");
        save_window_state_blocking(
            &app,
            "second".into(),
            serde_json::json!({"sessions": [{"id": "sess-5", "output": ""}]}),
            no_outputs(),
        )
        .unwrap();
        assert_eq!(loaded_output(&app, "main", 1), "old two\nand new\n");
        assert_eq!(loaded_output(&app, "main", 3), "closed before the first save\n");
        assert!(!std::fs::read_to_string(dir.join("state.json")).unwrap().contains("output"));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn windows_share_the_state_without_touching_each_others_output() {
        let (_guard, dir) = temp_state_dir("scrollback-windows");
        let app = crate::AppState::new(false);
        let window = |ids: &[&str]| {
            let sessions: Vec<JsonValue> =
                ids.iter().map(|id| serde_json::json!({"id": id, "output": ""})).collect();
            serde_json::json!({"sessions": sessions})
        };
        let ids_of = |window: &str| -> Vec<String> {
            let state = state_json(&dir);
            let w = state["windows"].as_array().unwrap().iter().find(|w| w["id"] == window).cloned();
            w.map(|w| {
                w["sessions"].as_array().unwrap().iter().map(|s| s["id"].as_str().unwrap().to_string()).collect()
            })
            .unwrap_or_default()
        };

        save_window_state_blocking(&app, "a".into(), window(&["sess-a1", "sess-a2"]), outputs(&[("sess-a1", "a1"), ("sess-a2", "a2")])).unwrap();
        save_window_state_blocking(&app, "b".into(), window(&["sess-b1"]), outputs(&[("sess-b1", "b1")])).unwrap();
        // A's later saves keep B's record and output, and the other way round.
        save_window_state_blocking(&app, "a".into(), window(&["sess-a1", "sess-a2"]), outputs(&[("sess-a1", "a1+")])).unwrap();
        save_window_state_blocking(&app, "b".into(), window(&["sess-b1"]), no_outputs()).unwrap();
        assert_eq!(ids_of("a"), ["sess-a1", "sess-a2"]);
        assert_eq!(ids_of("b"), ["sess-b1"]);
        assert_eq!(loaded_output(&app, "a", 0), "a1+");
        assert_eq!(loaded_output(&app, "a", 1), "a2");
        assert_eq!(loaded_output(&app, "b", 0), "b1");
        // A window cannot write output for a session it does not hold.
        save_window_state_blocking(&app, "b".into(), window(&["sess-b1"]), outputs(&[("sess-a1", "hijacked")])).unwrap();
        assert_eq!(loaded_output(&app, "a", 0), "a1+");

        // A session moves from A to B, receiver saving first: the file is
        // kept through A's save because B holds the session by then.
        save_window_state_blocking(&app, "b".into(), window(&["sess-b1", "sess-a2"]), outputs(&[("sess-a2", "a2 moved")])).unwrap();
        save_window_state_blocking(&app, "a".into(), window(&["sess-a1"]), no_outputs()).unwrap();
        assert_eq!(loaded_output(&app, "b", 1), "a2 moved");

        // The other order — the source drops it before the receiver saved:
        // the receiver's save brings the output along again.
        save_window_state_blocking(&app, "a".into(), window(&[]), no_outputs()).unwrap();
        assert_eq!(scrollback_files(&dir), ["sess-a2.txt", "sess-b1.txt"]);
        save_window_state_blocking(&app, "b".into(), window(&["sess-b1", "sess-a2", "sess-a1"]), outputs(&[("sess-a1", "a1 moved")])).unwrap();
        assert_eq!(loaded_output(&app, "b", 2), "a1 moved");
        assert_eq!(loaded_output(&app, "b", 0), "b1");

        // Removing a window removes its sessions' files and nothing else.
        save_window_state_blocking(&app, "c".into(), window(&["sess-c1"]), outputs(&[("sess-c1", "c1")])).unwrap();
        delete_window_state_sync(&app, "b").unwrap();
        assert_eq!(scrollback_files(&dir), ["sess-c1.txt"]);
        assert_eq!(ids_of("b"), Vec::<String>::new());
        assert_eq!(loaded_output(&app, "c", 0), "c1");

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn output_that_cannot_be_written_fails_the_save_and_keeps_the_state() {
        let (_guard, dir) = temp_state_dir("scrollback-fail");
        let app = crate::AppState::new(false);
        let legacy = serde_json::json!({"windows": [
            {"id": "main", "sessions": [{"id": "sess-1", "output": "inline\n"}]},
        ]});
        let raw = serde_json::to_string(&legacy).unwrap();
        std::fs::write(dir.join("state.json"), &raw).unwrap();
        // A directory where the temp file goes: the output cannot be written.
        std::fs::create_dir_all(dir.join("scrollback/sess-1.txt.tmp/keep")).unwrap();

        let save = |outputs| {
            save_window_state_blocking(
                &app,
                "main".into(),
                serde_json::json!({"sessions": [{"id": "sess-1", "output": ""}]}),
                outputs,
            )
        };
        // Neither the migration of inline output nor a new output may fail
        // quietly: state.json would be written without the output.
        assert!(save(no_outputs()).is_err());
        assert!(save(outputs(&[("sess-1", "new\n")])).is_err());
        assert_eq!(std::fs::read_to_string(dir.join("state.json")).unwrap(), raw);
        assert!(!dir.join("state.json.bak").exists());
        assert_eq!(loaded_output(&app, "main", 0), "inline\n");

        std::fs::remove_dir_all(dir.join("scrollback/sess-1.txt.tmp")).unwrap();
        save(outputs(&[("sess-1", "new\n")])).unwrap();
        assert_eq!(loaded_output(&app, "main", 0), "new\n");

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn output_file_names_are_safe_and_distinct() {
        assert_eq!(
            output_file_name("3f2b8c1e-9a4d-4e0b-8f6a-1c2d3e4f5a6b"),
            "3f2b8c1e-9a4d-4e0b-8f6a-1c2d3e4f5a6b.txt"
        );
        assert_eq!(output_file_name("mb1x2y3z-a1b2c"), "mb1x2y3z-a1b2c.txt");
        // Anything that could leave the folder, collide on a case-insensitive
        // file system or hit a reserved name is encoded.
        for id in ["../../etc/passwd", "a/b", "a\\b", "nul", "", ".", "Sess-1", "sess 1", "sess.1"] {
            let name = output_file_name(id);
            assert!(name.starts_with('~') && name.ends_with(".txt"), "{id:?} → {name}");
            assert!(name[1..name.len() - 4].bytes().all(|b| b.is_ascii_hexdigit()), "{id:?} → {name}");
        }
        assert_ne!(output_file_name("Sess-1"), output_file_name("sess-1"));
        assert_eq!(output_file_name(&"a".repeat(97)).len(), 1 + 2 * 97 + 4);
    }

    #[test]
    fn kv_store_missing_corrupt_and_unreadable() {
        let (_guard, dir) = temp_state_dir("kv");
        let kv = dir.join("kv.json");

        // Missing file: empty store, first write creates it.
        assert_eq!(kv_get("a".into()).unwrap(), None);
        kv_set("a".into(), Some("1".into())).unwrap();
        kv_set("b".into(), Some("2".into())).unwrap();
        assert_eq!(kv_get("a".into()).unwrap().as_deref(), Some("1"));
        kv_set("b".into(), None).unwrap();
        assert_eq!(kv_get("b".into()).unwrap(), None);

        // Unreadable (not NotFound): reads and writes fail, nothing replaced.
        let saved = dir.join("kv.json.saved");
        std::fs::rename(&kv, &saved).unwrap();
        std::fs::create_dir(&kv).unwrap();
        assert!(kv_get("a".into()).is_err());
        assert!(kv_set("c".into(), Some("3".into())).is_err());
        assert!(kv.is_dir(), "kv_set did not write over an unreadable store");
        assert!(!dir.join("kv.json.failed").exists(), "an I/O error is not corruption");
        std::fs::remove_dir(&kv).unwrap();
        std::fs::rename(&saved, &kv).unwrap();
        assert_eq!(kv_get("a".into()).unwrap().as_deref(), Some("1"), "store survived");

        // Corrupt: quarantined under a unique name, store starts empty.
        std::fs::write(&kv, "{ broken").unwrap();
        kv_set("c".into(), Some("3".into())).unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("kv.json.failed")).unwrap(), "{ broken");
        assert_eq!(kv_get("c".into()).unwrap().as_deref(), Some("3"));
        assert_eq!(kv_get("a".into()).unwrap(), None);

        // Valid JSON that is not an object is corrupt too; the earlier
        // quarantined file is kept.
        std::fs::write(&kv, "[1]").unwrap();
        assert_eq!(kv_get("c".into()).unwrap(), None);
        assert_eq!(std::fs::read_to_string(dir.join("kv.json.failed")).unwrap(), "{ broken");
        assert_eq!(std::fs::read_to_string(dir.join("kv.json.failed.1")).unwrap(), "[1]");
        assert!(!kv.exists());

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn atomic_write_replaces_or_keeps_the_file() {
        let dir = std::env::temp_dir().join(format!(
            "axn-term-atomic-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("kv.json");

        atomic_write(&path, b"{\"a\":\"1\"}").unwrap();
        atomic_write(&path, b"{\"a\":\"2\"}").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"a\":\"2\"}");
        assert!(!dir.join("kv.json.tmp").exists(), "temp file renamed away");

        // The temp file cannot be created: the error surfaces and the
        // previous contents survive untouched.
        std::fs::create_dir(dir.join("kv.json.tmp")).unwrap();
        assert!(atomic_write(&path, b"{}").is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"a\":\"2\"}");

        std::fs::remove_dir_all(&dir).ok();
    }

    /// Invalid UTF-8 is a corrupt file, not a read error: every load and
    /// save would fail until the user repairs it by hand.
    #[test]
    fn invalid_utf8_is_corruption() {
        let (_guard, dir) = temp_state_dir("utf8");
        std::fs::write(dir.join("state.json.bak"), r#"{"windows":[{"id":"main"}]}"#).unwrap();
        std::fs::write(dir.join("state.json"), b"{\"windows\":[{\"id\":\"ma\xff\"}]}").unwrap();
        let loaded = read_shell_state().unwrap();
        assert!(loaded.restored_from_backup);
        assert_eq!(loaded.failed_file.as_deref(), Some("state.json.failed"));

        std::fs::write(dir.join("kv.json"), b"{\"a\":\"\xff\"}").unwrap();
        assert_eq!(kv_get("a".into()).unwrap(), None);
        assert_eq!(std::fs::read(dir.join("kv.json.failed")).unwrap(), b"{\"a\":\"\xff\"}");

        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    fn mode(path: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    #[cfg(unix)]
    fn chmod(path: &Path, mode: u32) {
        std::fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(mode)).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn state_and_output_are_private() {
        let (_guard, dir) = temp_state_dir("private");
        // As an earlier version left them.
        std::fs::create_dir(dir.join("scrollback")).unwrap();
        for folder in [dir.clone(), dir.join("scrollback")] {
            chmod(&folder, 0o755);
        }
        for file in ["state.json", "state.json.tmp", "scrollback/sess-1.txt", "kv.json"] {
            std::fs::write(dir.join(file), "{}").unwrap();
            chmod(&dir.join(file), 0o644);
        }

        save_window_state_blocking(
            &crate::AppState::new(false),
            "main".into(),
            serde_json::json!({"sessions": [{"id": "sess-1"}]}),
            outputs(&[("sess-1", "secret\n")]),
        )
        .unwrap();
        kv_set("a".into(), Some("1".into())).unwrap();
        write_config("theme: dark\n".into()).unwrap();
        for folder in ["", "scrollback"] {
            assert_eq!(mode(&dir.join(folder)), 0o700, "{folder}");
        }
        for file in ["state.json", "scrollback/sess-1.txt", "kv.json", "config.yaml"] {
            assert_eq!(mode(&dir.join(file)), 0o600, "{file}");
        }

        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn a_file_the_user_edits_keeps_its_mode() {
        let (_guard, dir) = temp_state_dir("mode");
        for (file, set) in [("plugins.yaml", 0o600), ("config.yaml", 0o640)] {
            std::fs::write(dir.join(file), "a: 1\n").unwrap();
            chmod(&dir.join(file), set);
        }
        write_plugins("a: 2\n".into()).unwrap();
        write_config("a: 2\n".into()).unwrap();
        assert_eq!(mode(&dir.join("plugins.yaml")), 0o600);
        assert_eq!(mode(&dir.join("config.yaml")), 0o640);
        assert_eq!(read_config().unwrap().as_deref(), Some("a: 2\n"));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_config_is_written_through_the_link() {
        use std::os::unix::fs::symlink;
        let (_guard, dir) = temp_state_dir("link");
        let dotfiles = dir.join("dotfiles");
        std::fs::create_dir(&dotfiles).unwrap();
        // A chain of relative links whose end does not exist yet.
        symlink("dotfiles/axn.yaml", dir.join("config.yaml")).unwrap();
        symlink("../dotfiles/real.yaml", dotfiles.join("axn.yaml")).unwrap();
        for text in ["a: 1\n", "a: 2\n"] {
            write_config(text.into()).unwrap();
            assert_eq!(std::fs::read_link(dir.join("config.yaml")).unwrap(), Path::new("dotfiles/axn.yaml"));
            assert_eq!(std::fs::read_link(dotfiles.join("axn.yaml")).unwrap(), Path::new("../dotfiles/real.yaml"));
            assert_eq!(std::fs::read_to_string(dotfiles.join("real.yaml")).unwrap(), text);
        }
        assert_eq!(std::fs::read_dir(&dotfiles).unwrap().count(), 2, "no temp file left");

        symlink("plugins.yaml", dir.join("plugins.yaml")).unwrap();
        assert!(write_plugins("a: 1\n".into()).is_err(), "a link to itself has no end");

        std::fs::remove_dir_all(&dir).ok();
    }
}
