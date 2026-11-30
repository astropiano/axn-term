# Online session hosts (gateway env)

`apps/gateway/SessionHostContainerService.cs` spawns one container per
user. Env knobs (passed through `scenarios/axn-term-online/compose.yaml`
(dev) or `deploy/compose.prod.yaml` (production, see
[deployment.md](deployment.md))):

- `SESSION_HOST_RUNTIME=kata` + `SESSION_HOST_DIND=1` +
  `SESSION_HOST_USER=0:0` — per-user VM with an inner dockerd.
- `SESSION_HOST_HOME_VOLUME=<prefix>` — named volume `<prefix>-<user>`
  mounted at `/home/<user>`; `$HOME` persists across host recreation.
- `SESSION_HOST_NIX_VOLUME=<prefix>` — named volume mounted at `/nix`,
  seeded once from the image's `/opt/nix-seed` (a full single-user nix
  install). Entrypoint writes `/etc/nix/nix.conf` (unsandboxed builds,
  flakes) and puts the nix profiles on PATH via `/etc/profile.d/nix.sh` +
  `/etc/bash.bashrc`.
- `SESSION_HOST_PREFIX` — container name prefix (default `axn-term-host`);
  `SESSION_HOST_HOSTNAME` — in-guest hostname (default `axn-machine`).
- `AXN_NIX_FLAKE` — deployment-wide default home-manager flake ref.
- `SESSION_HOST_MEMORY` / `SESSION_HOST_PIDS` / `SESSION_HOST_CPUS` —
  per-container limits (defaults `4g` / `4096` / `2`; `0` lifts).
- `SESSION_HOST_ALLOW_UNSAFE_RUNC=1` — permit `SESSION_HOST_DIND`/
  `SESSION_HOST_PRIVILEGED` without kata (the gateway refuses otherwise —
  DIND under runc is effectively host root).
- `AXN_EXEC_TIMEOUT_SECONDS` — session-host `exec` timeout (default 120;
  the process tree is killed on timeout or cancel).

## Container identity and secrets

Hosts only accept requests carrying the per-container secret the gateway
generates at create time (`AXN_SESSION_HOST_SECRET` in container env, sent
as `X-Axn-Session-Secret`). The entrypoint moves it into a root-only file
(`AXN_SESSION_HOST_SECRET_FILE`) before starting the host, so no PTY or
exec child inherits it. A host without the env refuses to start unless
`AXN_SESSION_HOST_INSECURE=1` (local runs only); the gateway recreates
pre-secret containers. Containers are keyed by the token's username when it
is already clean ASCII (`[a-z0-9_-]`), else
`<ascii-prefix>-<8 hex of sha256(name)>` so distinct names never share a
container or home volume; tokens without an identity claim are rejected.

## Per-user environment sources

Applied on every spawn, in the background (see
`scenarios/axn-term-online/session-host/entrypoint.sh`):

- `~/.config/axn-term/nix-flake` — home-manager flake ref (wins over
  `AXN_NIX_FLAKE`); applied via `nix run home-manager/master -- switch`.
- `~/.config/axn-term/nix-packages` — one `nix profile install` arg per
  line.
- `~/.axn-term/bootstrap.sh` — imperative escape hatch.

Setup output lands in `~/.local/state/axn-term/{nix-setup,bootstrap}.log`.
`POST /session/recreate` (gateway, authenticated) force-removes the
caller's session host; the next `/ws` connect respawns it with volumes
reattached — the user-facing "re-apply my environment" trigger. Spawns are
serialized per user in the gateway (StrictMode double-mounts race
otherwise).

## The `/ws` protocol

Raw PTY frames plus JSON control messages: `resize`, `fs-read`, `fs-write`,
`fs-stat`, `fs-list`, `fs-mkdir`, `cwd`, `exec`, `fg-process`, `session`.
`fg-process` reports the foreground pgrp leader comm (host reads
`/proc/<pid>/stat` tpgid → `/proc/<tpgid>/comm`; `null` while the shell
itself is foreground). The host closes `/ws` with code `4001`
(`pty-exited`) when the shell exits and the gateway forwards close codes
unchanged; `WsBackend` treats only `4001` as a session exit
(`PTY_EXITED_CLOSE_CODE`) — any other close keeps the session and prints a
"connection lost" notice (no auto-reconnect yet).
