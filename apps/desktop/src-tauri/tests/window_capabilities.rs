use std::collections::BTreeMap;
use tauri::utils::{
    acl::{capability::Capability, resolved::Resolved, ExecutionContext},
    platform::Target,
};

fn capability(json: &str) -> Capability {
    serde_json::from_str(json).unwrap()
}

fn default_capability() -> Capability {
    capability(include_str!("../capabilities/default.json"))
}

fn exec_capability() -> Capability {
    capability(include_str!("../capabilities/exec.json"))
}

fn dev_settings_capability() -> Capability {
    capability(include_str!("../capabilities/dev-settings.json"))
}

fn resolve_all(capabilities: Vec<Capability>) -> Resolved {
    let manifests =
        serde_json::from_str(include_str!("../gen/schemas/acl-manifests.json")).unwrap();
    Resolved::resolve(
        &manifests,
        capabilities
            .into_iter()
            .map(|c| (c.identifier.clone(), c))
            .collect::<BTreeMap<_, _>>(),
        Target::current(),
    )
    .unwrap()
}

fn resolve(capability: Capability) -> Resolved {
    resolve_all(vec![capability])
}

/// The shipped app: every capability the shipped tauri.conf.json enables.
fn shipped() -> Resolved {
    resolve_all(vec![default_capability(), exec_capability()])
}

fn json(raw: &str) -> serde_json::Value {
    serde_json::from_str(raw).unwrap()
}

/// Commands in lib.rs `generate_handler!`.
fn handler_commands() -> Vec<String> {
    let lib = include_str!("../src/lib.rs");
    let start = lib.find("generate_handler![").expect("generate_handler! in lib.rs");
    let block = &lib[start..start + lib[start..].find("])").unwrap()];
    block
        .lines()
        .filter_map(|l| l.trim().strip_suffix(','))
        .filter_map(|l| l.rsplit_once("::").map(|(_, c)| c.to_string()))
        .collect()
}

/// Commands in the build.rs app ACL manifest.
fn manifest_commands() -> Vec<String> {
    let build = include_str!("../build.rs");
    let start = build.find("const APP_COMMANDS").unwrap();
    build[start..]
        .lines()
        .skip(1)
        .take_while(|l| !l.starts_with("];"))
        .map(|l| l.trim().trim_end_matches(',').trim_matches('"').to_string())
        .collect()
}

fn allowed_for(resolved: &Resolved, command: &str, label: &str) -> bool {
    resolved.allowed_commands.get(command).is_some_and(|permissions| {
        permissions.iter().any(|p| {
            matches!(p.context, ExecutionContext::Local)
                && p.windows.iter().any(|w| w.matches(label))
        })
    })
}

const APP_WINDOWS: [&str; 5] = ["main", "w-0", "w-19", "w-restored", "settings"];

/// Exec-type and scope-widening commands: spawn or drive a process, proxy a
/// request, or widen the fs scope / navigation guard.
const EXEC_COMMANDS: [&str; 11] = [
    "create_session",
    "write_session",
    "write_when_raw",
    "create_subshell",
    "plugin_exec",
    "acp_spawn",
    "acp_write",
    "git_exec",
    "remote_fetch",
    "allow_file_roots",
    "allow_frame_origin",
];

#[test]
fn shell_commands_are_available_to_all_app_windows_only() {
    let capability = default_capability();
    assert!(capability.local);
    // The shipped capability trusts no remote origin at all — the vite
    // dev-server origin lives in the hmr-only dev-hmr capability.
    assert!(capability.remote.is_none(), "default capability must not grant remote urls");
    let resolved = resolve(capability);
    for command in [
        "plugin:event|listen",
        "plugin:fs|read_text_file",
        "plugin:fs|write_text_file",
        "plugin:window|close",
        "read_config",
        "fs_read_text",
        "close_session",
    ] {
        // `settings`: the macOS Preferences window (lib.rs menu handler).
        for label in APP_WINDOWS {
            assert!(allowed_for(&resolved, command, label), "{command} denied for {label}");
        }
        for label in ["untrusted", "dev-settings"] {
            assert!(!allowed_for(&resolved, command, label), "{command} granted to {label}");
        }
    }
}

/// The app ACL manifest (build.rs) lists exactly the registered commands, and
/// the shipped capabilities grant each one — a command missing from either
/// would be rejected at runtime ("not allowed by ACL").
#[test]
fn every_app_command_is_in_the_manifest_and_granted() {
    let mut handlers = handler_commands();
    let mut manifest = manifest_commands();
    assert!(handlers.len() > 50, "parsed {handlers:?}");
    handlers.sort();
    manifest.sort();
    assert_eq!(handlers, manifest, "build.rs APP_COMMANDS drifted from generate_handler!");
    let resolved = shipped();
    for command in &handlers {
        assert!(allowed_for(&resolved, command, "main"), "{command} not granted to main");
    }
}

/// Exec-type commands are only reachable from the app's own windows on the
/// local origin: never from remote URLs (an external view or a navigated
/// page), never from a window no capability names, and never through the
/// plain `default` capability (they live in `exec` alone).
#[test]
fn exec_commands_are_local_app_windows_only() {
    let exec = exec_capability();
    assert!(exec.local);
    assert!(exec.remote.is_none(), "exec capability must not grant remote urls");
    let shipped_conf = json(include_str!("../tauri.conf.json"));
    assert_eq!(
        shipped_conf["app"]["security"]["capabilities"],
        serde_json::json!(["default", "exec"])
    );

    let resolved = shipped();
    for command in EXEC_COMMANDS {
        let permissions = resolved.allowed_commands.get(command).expect(command);
        assert!(
            permissions.iter().all(|p| matches!(p.context, ExecutionContext::Local)),
            "{command} reachable from a remote origin"
        );
        for label in APP_WINDOWS {
            assert!(allowed_for(&resolved, command, label), "{command} denied for {label}");
        }
        for label in ["dev-settings", "untrusted", "preview", "w"] {
            assert!(!allowed_for(&resolved, command, label), "{command} granted to {label}");
        }
        let default_only = resolve(default_capability());
        assert!(
            !default_only.allowed_commands.contains_key(command),
            "{command} granted by default — exec commands belong in exec.json"
        );
    }

    // The hmr control window gets its own dev_hmr_* commands, nothing more.
    let dev = resolve(dev_settings_capability());
    for command in EXEC_COMMANDS {
        assert!(!dev.allowed_commands.contains_key(command), "{command} in dev-settings");
    }
    assert!(!dev.allowed_commands.contains_key("plugin:fs|write_text_file"));
    assert!(allowed_for(&dev, "dev_hmr_start", "dev-settings"));
}

fn write_denies(resolved: &Resolved, command: &str) -> Vec<String> {
    resolved.allowed_commands[command]
        .iter()
        .filter_map(|c| c.scope_id)
        .flat_map(|id| resolved.command_scope[&id].deny.iter())
        .map(|v| serde_json::to_string(v).unwrap())
        .collect()
}

/// fs writes are an allowlist: the capability grants no static write scope
/// at all (`fs:scope-home` is gone) — only the app's own dirs granted at
/// startup (lib.rs), user-chosen `fileAccessRoots` (files.rs refuses `$HOME`,
/// hidden and startup dirs) and dialog-picked files are writable. The deny
/// list wins over every runtime grant and keeps persistence paths closed.
#[test]
fn fs_writes_are_an_allowlist_and_deny_persistence_paths() {
    let resolved = resolve(default_capability());
    // fs:default only scopes the app's own $APP* dirs; nothing under $HOME.
    for scope in resolved.global_scope.values() {
        for allow in &scope.allow {
            let allow = serde_json::to_string(allow).unwrap();
            assert!(!allow.contains("$HOME"), "global fs scope allows {allow}");
        }
    }
    for command in ["plugin:fs|write_text_file", "plugin:fs|mkdir"] {
        let allows: usize = resolved.allowed_commands[command]
            .iter()
            .filter_map(|c| c.scope_id)
            .map(|id| resolved.command_scope[&id].allow.len())
            .sum();
        assert_eq!(allows, 0, "{command} has a static allow scope");
        let denies = write_denies(&resolved, command);
        for path in [
            "$HOME/.ssh/**",
            "$HOME/.gnupg/**",
            "$HOME/.bashrc",
            "$HOME/.zshrc",
            "$HOME/.profile",
            "$HOME/.config/**",
            "$HOME/.local/**",
            "$HOME/bin/**",
            "$HOME/.gitconfig",
            "$HOME/.npmrc",
            "$HOME/Library/LaunchAgents/**",
            "$HOME/AppData/Roaming/Microsoft/Windows/Start Menu/**",
            "**/.git/**",
            "**/*.desktop",
        ] {
            assert!(
                denies.iter().any(|d| d.contains(&format!("\"{path}\""))),
                "{command} does not deny {path}"
            );
        }
    }
    // Only the write commands the frontend uses are granted — no remove,
    // rename, copy or truncate.
    for command in [
        "plugin:fs|remove",
        "plugin:fs|rename",
        "plugin:fs|copy_file",
        "plugin:fs|truncate",
        "plugin:fs|write_file",
    ] {
        assert!(!resolved.allowed_commands.contains_key(command), "{command} granted");
    }
}

/// The dev-server origin is trusted only by axn-term-hmr: dev-hmr is never
/// enabled by the shipped config, names exactly the vite origin, and grants
/// exactly what `default` + `exec` grant.
#[test]
fn dev_hmr_remote_origin_is_hmr_only_and_exact() {
    let hmr = json(include_str!("../tauri.term-hmr.conf.json"));
    assert_eq!(
        hmr["app"]["security"]["capabilities"],
        serde_json::json!(["default", "exec", "dev-settings", "dev-hmr"])
    );
    assert_eq!(hmr["build"]["frontendDist"], "http://127.0.0.1:5914");

    let raw = json(include_str!("../capabilities/dev-hmr.json"));
    let dev = capability(include_str!("../capabilities/dev-hmr.json"));
    assert!(!dev.local);
    assert_eq!(
        dev.remote.as_ref().map(|r| r.urls.clone()),
        Some(vec!["http://127.0.0.1:5914/*".to_string()])
    );
    let default = json(include_str!("../capabilities/default.json"));
    let exec = json(include_str!("../capabilities/exec.json"));
    let mut expected = default["permissions"].as_array().unwrap().clone();
    expected.extend(exec["permissions"].as_array().unwrap().iter().cloned());
    assert_eq!(
        raw["permissions"],
        serde_json::Value::Array(expected),
        "dev-hmr drifted from default + exec"
    );
    let resolved = resolve(dev);
    assert!(resolved.allowed_commands.contains_key("plugin:fs|write_text_file"));
    assert!(resolved.allowed_commands.contains_key("plugin_exec"));
}

/// The shipped webview has a CSP: no plugins/objects, no `<base>` hijack,
/// no eval and no remote scripts in the app page, and Tauri does not append
/// per-script hashes (they would switch off 'unsafe-inline', which sandboxed
/// plugin frames inherit and need).
#[test]
fn shipped_webview_has_a_csp() {
    let shipped = json(include_str!("../tauri.conf.json"));
    let security = &shipped["app"]["security"];
    let csp = security["csp"].as_object().expect("csp must be set");
    assert_eq!(csp["object-src"], "'none'");
    assert_eq!(csp["base-uri"], "'self'");
    assert_eq!(csp["default-src"], "'self'");
    let script = csp["script-src"].as_str().unwrap();
    assert!(!script.contains("unsafe-eval"), "{script}");
    for source in script.split_whitespace() {
        assert!(
            ["'self'", "'unsafe-inline'", "blob:"].contains(&source),
            "unexpected script source {source}"
        );
    }
    let frame = csp["frame-src"].as_str().unwrap();
    for source in frame.split_whitespace() {
        assert!(["http:", "https:"].contains(&source), "unexpected frame source {source}");
    }
    assert!(csp["connect-src"].as_str().unwrap().contains("ipc:"));
    assert_eq!(
        security["dangerousDisableAssetCspModification"],
        serde_json::json!(["script-src", "style-src"])
    );
}
