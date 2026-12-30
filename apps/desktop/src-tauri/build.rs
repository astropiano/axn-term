fn main() {
    // Build timestamp for the About panel. Re-run whenever the embedded
    // frontend changes too — a frontend-only rebuild must not keep an old
    // date (cargo would otherwise skip this script).
    println!("cargo:rerun-if-changed=../dist");
    println!("cargo:rerun-if-changed=src");
    println!("cargo:rustc-env=AXN_BUILD_DATE={}", build_timestamp());
    // An app ACL manifest makes every app command need an explicit grant in
    // a capability (capabilities/*.json): exec-type commands are then only
    // reachable from the app's own windows on the local origin — never from
    // remote origins, iframes or windows that no capability names.
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(APP_COMMANDS)),
    )
    .expect("failed to run tauri-build")
}

/// Every command in `generate_handler!` (lib.rs) — kept in sync by
/// tests/window_capabilities.rs. Each one gets an `allow-<command>`
/// permission that a capability must grant.
const APP_COMMANDS: &[&str] = &[
    "attach_output",
    "ack_output",
    "control_reply",
    "allow_file_roots",
    "allow_frame_origin",
    "get_default_shell",
    "list_shells",
    "create_session",
    "write_session",
    "write_when_raw",
    "pause_session",
    "resume_session",
    "resize_session",
    "get_foreground_process",
    "current_exe_path",
    "get_session_cwd",
    "get_session_tty",
    "get_memory_stats",
    "get_session_processes",
    "stat_path",
    "fs_read_text",
    "fs_read_bytes",
    "fs_read_dir",
    "fs_exists",
    "open_directory",
    "reveal_path",
    "clipboard_write_text",
    "clipboard_write_image",
    "clipboard_read_text",
    "get_git_repo",
    "git_exec",
    "close_session",
    "load_window_state",
    "save_window_state",
    "delete_window_state",
    "read_plugins",
    "write_plugins",
    "read_config",
    "write_config",
    "list_fonts",
    "kv_get",
    "kv_set",
    "list_external_plugins",
    "read_external_plugin",
    "list_external_plugin_dirs",
    "list_user_themes",
    "read_external_plugin_file",
    "create_subshell",
    "set_subshell_parent",
    "plugin_exec",
    "resolve_processes",
    "create_window",
    "toggle_menu",
    "set_titlebar_color",
    "save_dropped_file",
    "secure_get",
    "remote_auth_report",
    "remote_publish_report",
    "remote_eval_result",
    "remote_fetch",
    "remote_announce",
    "set_stay_awake",
    "secure_set",
    "host_status",
    "host_start",
    "host_stop",
    "host_admin_token",
    "set_log_level",
    "log_dir",
    "dev_hmr_status",
    "dev_hmr_set_repo",
    "dev_hmr_set_real_state",
    "dev_hmr_start",
    "dev_hmr_stop",
    "dev_hmr_free_port",
    "dev_hmr_install",
    "dev_hmr_open_main",
    "perf_mark",
    "acp_spawn",
    "acp_write",
    "acp_close",
];

/// `YYYY-MM-DD HH:MM UTC` for "now" — civil-from-days (Howard Hinnant), so
/// no date crate is needed in the build script.
fn build_timestamp() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let days = secs.div_euclid(86_400);
    let tod = secs.rem_euclid(86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02} {:02}:{:02} UTC",
        tod / 3_600,
        (tod % 3_600) / 60
    )
}
