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
//! `containerShell`) or flat `sandboxMode`-style keys; `AXN_SANDBOX_*` env
//! vars win. Read per spawn so config edits apply to new sessions.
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

/// `sandbox:` mapping entries plus flat top-level scalars — same
/// comment-stripping, no-YAML-dep style as `logfile::config_scalars`.
fn config_scalars() -> Vec<(String, String)> {
    let Ok(path) = crate::persist::config_file() else { return Vec::new() };
    let Ok(raw) = std::fs::read_to_string(path) else { return Vec::new() };
    let mut in_sandbox = false;
    raw.lines()
        .filter_map(|line| {
            let trimmed = line.trim_start();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                return None;
            }
            let (key, value) = trimmed.split_once(':')?;
            let value = value
                .split('#')
                .next()
                .unwrap_or("")
                .trim()
                .trim_matches('"')
                .trim_matches('\'');
            if line.len() == trimmed.len() {
                in_sandbox = key.trim() == "sandbox" && value.is_empty();
                if in_sandbox {
                    return None;
                }
                return Some((key.trim().to_string(), value.to_string()));
            }
            in_sandbox.then(|| (format!("sandbox.{}", key.trim()), value.to_string()))
        })
        .collect()
}

pub(crate) fn policy() -> Policy {
    let scalars = config_scalars();
    let find = |names: &[&str]| {
        scalars
            .iter()
            .find(|(k, _)| names.contains(&k.as_str()))
            .map(|(_, v)| v.clone())
    };
    let mode = std::env::var("AXN_SANDBOX_MODE")
        .ok()
        .or_else(|| find(&["sandbox.mode", "sandboxMode"]))
        .unwrap_or_default();
    Policy {
        mode: match mode.trim().to_ascii_lowercase().as_str() {
            "user" => Mode::User,
            "container" => Mode::Container,
            _ => Mode::Off,
        },
        user: std::env::var("AXN_SANDBOX_USER")
            .ok()
            .or_else(|| find(&["sandbox.user", "sandboxUser"]))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "axn-agent".into()),
        container: std::env::var("AXN_SANDBOX_CONTAINER")
            .ok()
            .or_else(|| find(&["sandbox.container", "sandboxContainer"]))
            .unwrap_or_default(),
        container_shell: std::env::var("AXN_SANDBOX_CONTAINER_SHELL")
            .ok()
            .or_else(|| find(&["sandbox.containerShell", "sandboxContainerShell"]))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "sh -l".into()),
    }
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

    #[test]
    fn off_mode_is_a_passthrough() {
        let (prog, args) = wrapped(&policy(Mode::Off), "sh", &["-c".into(), "id".into()], None, &[], None).unwrap();
        assert_eq!(prog, "sh");
        assert_eq!(args, vec!["-c".to_string(), "id".to_string()]);
    }
}
