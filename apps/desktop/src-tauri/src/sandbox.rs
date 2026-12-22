//! `sandbox` — confines spawned session shells, mirroring the session
//! host's `AXN_SANDBOX_*` configuration. Modes:
//!
//! - `off` (default): spawn as the app user — the historical behavior.
//! - `user`: every spawn becomes `sudo -n -H -u <user> -- <shell>` (Unix
//!   only; needs a NOPASSWD sudoers rule and the repo ACL-granted to the
//!   restricted user). The kernel enforces the boundary — the app keeps
//!   running as the real user while the session cannot read anything the
//!   restricted account cannot.
//! - `container`: every spawn becomes `docker exec -it <name> <shell>` —
//!   a persistent container sees only its bind mounts; mount the repo at
//!   the same absolute path as on the host so paths stay valid inside.
//!
//! Config: `sandbox:` mapping in config.yaml (`mode`, `user`, `container`,
//! `containerShell`; block style or one-line `{mode: container}`) or flat
//! `sandboxMode`-style keys; non-empty `AXN_SANDBOX_*` env vars win. Read
//! per spawn so config edits apply to new sessions.
//!
//! The policy fails closed: an unrecognised mode or a `sandbox:` value the
//! parser cannot read is a spawn error shown in the session's terminal,
//! never a silent fall back to `off`.
//!
//! Scope note: this covers session/sub-shell PTYs. `plugin_exec` stays
//! unwrapped — plugins legitimately reach host tools; fs access is already
//! bounded by the fs-plugin scope ($HOME + fileAccessRoots).

use portable_pty::CommandBuilder;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Mode {
    Off,
    User,
    Container,
}

pub(crate) struct Policy {
    pub(crate) mode: Mode,
    pub(crate) user: String,
    pub(crate) container: String,
    pub(crate) container_shell: String,
}

/// One `key: value` entry — `#` comment and surrounding quotes stripped.
fn scalar(entry: &str) -> Option<(&str, &str)> {
    let (key, value) = entry.split_once(':')?;
    fn unquote(s: &str) -> &str {
        let s = s.trim();
        s.strip_prefix('"')
            .and_then(|s| s.strip_suffix('"'))
            .or_else(|| s.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')))
            .unwrap_or(s)
    }
    Some((unquote(key), unquote(value.split('#').next().unwrap_or(""))))
}

/// `sandbox:` mapping entries (as `sandbox.<key>`) plus flat top-level
/// scalars — same comment-stripping, no-YAML-dep style as
/// `logfile::config_scalars`. The `sandbox` key is understood as a block
/// mapping (indented `key: value` lines) or a one-line flow mapping
/// (`sandbox: {mode: container, container: sbx}`); any other value is an
/// error, never skipped — a policy this parser cannot read must not turn
/// into "no sandbox".
fn config_scalars(raw: &str) -> Result<Vec<(String, String)>, String> {
    let mut out = Vec::new();
    let mut in_sandbox = false;
    for line in raw.lines() {
        let trimmed = line.trim_start();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let top_level = line.len() == trimmed.len();
        let Some((key, value)) = scalar(trimmed) else {
            // Not a `key: value` line (a list item, a document marker).
            if top_level {
                in_sandbox = false;
            }
            continue;
        };
        if !top_level {
            if in_sandbox {
                out.push((format!("sandbox.{key}"), value.to_string()));
            }
            continue;
        }
        in_sandbox = key == "sandbox" && value.is_empty();
        if key != "sandbox" {
            out.push((key.to_string(), value.to_string()));
        } else if !value.is_empty() {
            let unreadable = || {
                format!(
                    "cannot read the `sandbox:` setting in config.yaml ({}) — write it as an \
                     indented mapping or as `sandbox: {{mode: container}}`",
                    trimmed.trim_end()
                )
            };
            let body = value
                .strip_prefix('{')
                .and_then(|v| v.strip_suffix('}'))
                .filter(|v| !v.contains(['{', '}', '[', ']']))
                .ok_or_else(unreadable)?;
            for entry in body.split(',').filter(|e| !e.trim().is_empty()) {
                let (k, v) = scalar(entry).ok_or_else(unreadable)?;
                out.push((format!("sandbox.{k}"), v.to_string()));
            }
        }
    }
    Ok(out)
}

/// The mode a `sandbox.mode` / `AXN_SANDBOX_MODE` value names. Unset or
/// empty is `off`; so are the spellings a YAML writer may turn a bare
/// `off` into. Anything else unrecognised is an error: a typo such as
/// `contaner` must fail the spawn, not silently run the session unconfined.
fn parse_mode(value: &str) -> Result<Mode, String> {
    match value.trim().to_ascii_lowercase().as_str() {
        "" | "off" | "none" | "false" | "no" => Ok(Mode::Off),
        "user" => Ok(Mode::User),
        "container" => Ok(Mode::Container),
        other => Err(format!(
            "unknown sandbox mode '{other}' (sandbox.mode / AXN_SANDBOX_MODE) — expected \
             'off', 'user' or 'container'; refusing to start an unconfined session"
        )),
    }
}

/// The policy from `AXN_SANDBOX_*` (`env`, winning when non-empty) and the
/// raw config.yaml text.
fn resolve(env: impl Fn(&str) -> Option<String>, config: &str) -> Result<Policy, String> {
    let scalars = config_scalars(config)?;
    let setting = |var: &str, names: &[&str]| {
        env(var).filter(|v| !v.trim().is_empty()).or_else(|| {
            scalars
                .iter()
                .find(|(k, _)| names.contains(&k.as_str()))
                .map(|(_, v)| v.clone())
        })
    };
    Ok(Policy {
        mode: parse_mode(
            &setting("AXN_SANDBOX_MODE", &["sandbox.mode", "sandboxMode"]).unwrap_or_default(),
        )?,
        user: setting("AXN_SANDBOX_USER", &["sandbox.user", "sandboxUser"])
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "axn-agent".into()),
        container: setting("AXN_SANDBOX_CONTAINER", &["sandbox.container", "sandboxContainer"])
            .unwrap_or_default(),
        container_shell: setting(
            "AXN_SANDBOX_CONTAINER_SHELL",
            &["sandbox.containerShell", "sandboxContainerShell"],
        )
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "sh -l".into()),
    })
}

/// The effective policy for a spawn. An error — an unknown mode, a
/// `sandbox:` value the parser cannot read, an unreadable config file —
/// fails the spawn and reaches the user in the session's terminal; it never
/// degrades to an unsandboxed shell.
pub(crate) fn policy() -> Result<Policy, String> {
    let config = match crate::persist::config_file().map(std::fs::read_to_string) {
        Ok(Ok(raw)) => raw,
        // No config file (yet): nothing is configured.
        Ok(Err(e)) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Ok(Err(e)) => return Err(format!("cannot read config.yaml for the sandbox policy: {e}")),
        Err(_) => String::new(),
    };
    resolve(|var| std::env::var(var).ok(), &config)
}

/// Env pairs handed to `docker exec` as `-e` — the spawned process sees the
/// container's environment, never the client's, so the identity vars the
/// PTY layer sets must cross explicitly.
pub(crate) fn pty_env(session_id: &str) -> Vec<(String, String)> {
    let mut env = vec![
        ("TERM".into(), "xterm-256color".into()),
        ("COLORTERM".into(), "truecolor".into()),
        ("AXN_TERM_PTY_ID".into(), session_id.to_string()),
    ];
    if let Ok(dir) = crate::persist::state_dir() {
        env.push(("AXN_TERM_STATE_DIR".into(), dir.display().to_string()));
    }
    env
}

/// `prog args` rewritten across the sandbox boundary. In `Off` mode the
/// command passes through unchanged.
fn wrapped(
    policy: &Policy,
    prog: &str,
    args: &[String],
    cwd: Option<&str>,
    env: &[(String, String)],
    container: Option<&str>,
) -> Result<(String, Vec<String>), String> {
    match policy.mode {
        Mode::Off => Ok((prog.to_string(), args.to_vec())),
        Mode::User => {
            #[cfg(not(unix))]
            return Err("sandbox mode 'user' is not supported on this platform — use 'container'".into());
            #[cfg(unix)]
            {
                // `-n`: never prompt — a missing sudoers rule fails the
                // spawn loudly instead of hanging on a hidden password ask.
                let mut argv = vec![
                    "-n".into(),
                    "-H".into(),
                    "-u".into(),
                    policy.user.clone(),
                    "--".into(),
                    prog.to_string(),
                ];
                argv.extend(args.iter().cloned());
                Ok(("sudo".into(), argv))
            }
        }
        Mode::Container => {
            // A workspace's container overrides the configured default.
            let container = container.filter(|c| !c.is_empty()).unwrap_or(&policy.container);
            if container.is_empty() {
                return Err("sandbox container is not set (sandbox.container / AXN_SANDBOX_CONTAINER)".into());
            }
            // Session spawns are always PTYs: -i forwards input, -t gives
            // the container-side process a tty of its own.
            let mut argv = vec!["exec".into(), "-i".into(), "-t".into()];
            for (k, v) in env {
                argv.push("-e".into());
                argv.push(format!("{k}={v}"));
            }
            if let Some(dir) = cwd {
                argv.push("-w".into());
                argv.push(dir.to_string());
            }
            argv.push(container.to_string());
            argv.push(prog.to_string());
            argv.extend(args.iter().cloned());
            Ok(("docker".into(), argv))
        }
    }
}

/// A CommandBuilder for `prog args` under `policy`. `env` is applied to
/// the client too — PATH in particular decides whether the GUI-launched
/// app finds `docker`/`sudo` at all.
pub(crate) fn command_builder(
    policy: &Policy,
    prog: &str,
    args: &[String],
    cwd: Option<&str>,
    env: &[(String, String)],
    container: Option<&str>,
) -> Result<CommandBuilder, String> {
    let (prog, args) = wrapped(policy, prog, args, cwd, env, container)?;
    match policy.mode {
        Mode::Off => {}
        Mode::User => log::info!("sandbox: spawning in mode 'user' as {}", policy.user),
        Mode::Container => log::info!(
            "sandbox: spawning in mode 'container' in {}",
            container.filter(|c| !c.is_empty()).unwrap_or(&policy.container)
        ),
    }
    let mut cmd = CommandBuilder::new(prog);
    cmd.args(&args);
    for (k, v) in env {
        cmd.env(k, v);
    }
    Ok(cmd)
}

/// Login-shell command for a new session — `None` when unsandboxed (the
/// caller falls back to `CommandBuilder::new_default_prog()`, which wraps
/// the login shell the portable-pty way).
pub(crate) fn login_shell(
    policy: &Policy,
    host_shell: &str,
    cwd: Option<&str>,
    session_id: &str,
    container: Option<&str>,
) -> Result<Option<CommandBuilder>, String> {
    if policy.mode == Mode::Off {
        return Ok(None);
    }
    let (prog, args) = match policy.mode {
        // The host shell path means nothing inside a container — its own
        // configured shell (`sh -l` by default, bash is not guaranteed).
        Mode::Container => {
            let mut parts = policy.container_shell.split_whitespace();
            let prog = parts.next().ok_or("sandbox.containerShell is empty")?;
            (prog.to_string(), parts.map(str::to_string).collect())
        }
        // `shell -l`: bash/zsh login flag — the wrapped equivalent of
        // argv[0] = "-shell" that new_default_prog relies on.
        _ => (host_shell.to_string(), vec!["-l".to_string()]),
    };
    command_builder(policy, &prog, &args, cwd, &pty_env(session_id), container).map(Some)
}

#[cfg(test)]
mod sandbox_tests {
    use super::*;

    fn policy(mode: Mode) -> Policy {
        Policy {
            mode,
            user: "axn-agent".into(),
            container: "sbx".into(),
            container_shell: "sh -l".into(),
        }
    }

    #[cfg(unix)]
    #[test]
    fn user_mode_wraps_in_sudo() {
        let (prog, args) = wrapped(&policy(Mode::User), "/bin/zsh", &["-l".into()], None, &[], None).unwrap();
        assert_eq!(prog, "sudo");
        assert_eq!(args, vec!["-n", "-H", "-u", "axn-agent", "--", "/bin/zsh", "-l"]);
    }

    #[test]
    fn container_mode_builds_docker_exec() {
        let env = vec![("TERM".to_string(), "xterm-256color".to_string())];
        let (prog, args) = wrapped(
            &policy(Mode::Container),
            "sh",
            &["-l".into()],
            Some("/work"),
            &env,
            None,
        )
        .unwrap();
        assert_eq!(prog, "docker");
        assert_eq!(
            args,
            vec!["exec", "-i", "-t", "-e", "TERM=xterm-256color", "-w", "/work", "sbx", "sh", "-l"]
        );
    }

    #[test]
    fn container_override_wins_over_config() {
        // A workspace's container replaces the configured default; an empty
        // override falls back to it.
        let (prog, args) =
            wrapped(&policy(Mode::Container), "sh", &[], None, &[], Some("ws-sbx")).unwrap();
        assert_eq!(prog, "docker");
        assert_eq!(args[3], "ws-sbx");
        let (_, args) =
            wrapped(&policy(Mode::Container), "sh", &[], None, &[], Some("")).unwrap();
        assert_eq!(args[3], "sbx");
        // With no configured container the override alone satisfies the check.
        let mut p = policy(Mode::Container);
        p.container.clear();
        let (_, args) = wrapped(&p, "sh", &[], None, &[], Some("ws-sbx")).unwrap();
        assert_eq!(args[3], "ws-sbx");
    }

    #[test]
    fn container_mode_requires_a_container() {
        let mut p = policy(Mode::Container);
        p.container.clear();
        assert!(wrapped(&p, "sh", &[], None, &[], None).is_err());
    }

    fn no_env(_: &str) -> Option<String> {
        None
    }

    #[test]
    fn block_mapping_sets_the_policy() {
        let p = resolve(
            no_env,
            "theme: dark\nsandbox:\n  mode: \"Container\"  # agents only\n  container: 'sbx-1'\n  containerShell: bash -l\nother: 1\n",
        )
        .unwrap();
        assert_eq!(p.mode, Mode::Container);
        assert_eq!(p.container, "sbx-1");
        assert_eq!(p.container_shell, "bash -l");
        assert_eq!(p.user, "axn-agent");
    }

    #[test]
    fn flow_mapping_sets_the_policy() {
        let p = resolve(no_env, "sandbox: {mode: container, container: \"sbx\"}\n").unwrap();
        assert_eq!(p.mode, Mode::Container);
        assert_eq!(p.container, "sbx");
        let p = resolve(no_env, "\"sandbox\": { mode: user, user: agent }  # note\n").unwrap();
        assert_eq!(p.mode, Mode::User);
        assert_eq!(p.user, "agent");
        assert_eq!(resolve(no_env, "sandbox: {}\n").unwrap().mode, Mode::Off);
    }

    #[test]
    fn flat_keys_set_the_policy() {
        let p = resolve(no_env, "sandboxMode: user\nsandboxUser: bob\n").unwrap();
        assert_eq!(p.mode, Mode::User);
        assert_eq!(p.user, "bob");
    }

    #[test]
    fn an_unreadable_sandbox_value_is_an_error() {
        for config in [
            "sandbox: container\n",
            "sandbox: {mode: container\n",
            "sandbox: {mode: container, extra: {a: b}}\n",
            "sandbox: [container]\n",
            "sandbox: {container}\n",
        ] {
            assert!(resolve(no_env, config).is_err(), "{config}");
        }
    }

    #[test]
    fn an_unknown_mode_is_an_error_not_off() {
        for config in [
            "sandbox:\n  mode: contaner\n",
            "sandbox: {mode: docker}\n",
            "sandboxMode: on\n",
        ] {
            let err = resolve(no_env, config).err().expect(config);
            assert!(err.contains("unknown sandbox mode"), "{err}");
        }
        let env = |var: &str| (var == "AXN_SANDBOX_MODE").then(|| "contaner".to_string());
        assert!(resolve(env, "").is_err());
    }

    #[test]
    fn off_spellings_and_an_unset_mode_are_off() {
        for mode in ["off", "OFF", "none", "false", "no", "\"off\"", ""] {
            let p = resolve(no_env, &format!("sandbox:\n  mode: {mode}\n")).unwrap();
            assert_eq!(p.mode, Mode::Off, "{mode}");
        }
        assert_eq!(resolve(no_env, "").unwrap().mode, Mode::Off);
        assert_eq!(resolve(no_env, "theme: dark\n").unwrap().mode, Mode::Off);
        // Keys nested under another mapping are not the sandbox's.
        assert_eq!(resolve(no_env, "plugins:\n  mode: container\n").unwrap().mode, Mode::Off);
    }

    #[test]
    fn env_wins_and_an_empty_env_var_does_not_switch_the_sandbox_off() {
        let config = "sandbox:\n  mode: container\n  container: sbx\n";
        let env = |var: &str| (var == "AXN_SANDBOX_MODE").then(|| "user".to_string());
        assert_eq!(resolve(env, config).unwrap().mode, Mode::User);
        let empty = |var: &str| (var == "AXN_SANDBOX_MODE").then(String::new);
        assert_eq!(resolve(empty, config).unwrap().mode, Mode::Container);
        let off = |var: &str| (var == "AXN_SANDBOX_MODE").then(|| "off".to_string());
        assert_eq!(resolve(off, config).unwrap().mode, Mode::Off);
    }

    #[test]
    fn off_mode_is_a_passthrough() {
        let (prog, args) = wrapped(&policy(Mode::Off), "sh", &["-c".into(), "id".into()], None, &[], None).unwrap();
        assert_eq!(prog, "sh");
        assert_eq!(args, vec!["-c".to_string(), "id".to_string()]);
    }
}
