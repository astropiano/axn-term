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
- `SESSION_HOST_ID_SOURCE` — the token claim a user's id (container,
  volumes, data dir) is derived from: `username` (default) or `sub`. See
  [Container identity and secrets](#container-identity-and-secrets).
- `SESSION_HOST_NETWORK` — the network session hosts join (compose sets
  it). `SESSION_HOST_NETWORK_MODE` — `shared` (default: all of them on
  that one network) or `per-user` (one network per user, shared only with
  the gateway); `SESSION_HOST_GATEWAY_CONTAINER` — the gateway's own
  container for `per-user`. See [Session-host networks](#session-host-networks).
- `SESSION_HOST_PREFIX` — container name prefix (default `axn-term-host`);
  `SESSION_HOST_HOSTNAME` — in-guest hostname (default `axn-machine`).
- `AXN_NIX_FLAKE` — deployment-wide default home-manager flake ref.
- `SESSION_HOST_MEMORY` / `SESSION_HOST_PIDS` / `SESSION_HOST_CPUS` —
  per-container limits (defaults `4g` / `4096` / `2`; `0` lifts).
- `SESSION_HOST_ALLOW_UNSAFE_RUNC=1` — permit `SESSION_HOST_DIND`/
  `SESSION_HOST_PRIVILEGED` without kata (the gateway refuses otherwise —
  DIND under runc is effectively host root).
- `SESSION_HOST_HARDENING` — `1`: non-DIND, non-privileged session hosts
  are created with `no-new-privileges` and a reduced capability set.
  `0` (default) keeps the engine's default set. Off by default until it
  has been run against the stock image; recommended once it works with yours. See
  [Container hardening](#container-hardening).
- `Discovery__StateDir` — the gateway's own state directory (falls back
  to `AXN_STATE_DIR`, then `/tmp/axn-term`): the server id and
  `user-capabilities.json`, the per-user grants set through
  `PUT /admin/users/{id}/capabilities`. It must be writable and
  persistent — both compose files mount a volume there. A grant is
  written to a temp file and renamed into place before it takes effect;
  when that fails the request answers `500`, the gateway logs the error
  with the path, and nothing changes.
- `AXN_EXEC_TIMEOUT_SECONDS` — session-host `exec` timeout (default 120;
  the process tree is killed on timeout or cancel).
- `SESSION_HOST_IDLE_TIMEOUT_MINUTES` — minutes without any connection
  before a user's session host is stopped (default `1440` = 24 h; `0`
  never stops one). See [Idle session hosts](#idle-session-hosts).
- `Audit__Enabled` — the gateway's audit trail (default `true`). See
  [Audit trail](#audit-trail).

## Session-host networks

`SESSION_HOST_NETWORK_MODE` decides what a session host can reach besides
the internet:

- **`shared`** (default — what every deployment had before the setting
  existed). All session hosts join `SESSION_HOST_NETWORK`. The per-container
  secret protects the session-host port only: **anything a user starts in
  their shell and binds to a port (a dev server, a database, a debugger)
  is reachable from every other user's container**, and so are the hosts
  themselves on layer 2.
- **`per-user`**. Each user's container gets a network of its own,
  `<container name>-net` (e.g. `axn-term-host-alice-net`, labelled
  `axn-term-user=<id>`), that only that container and the gateway are
  attached to. On every connect the gateway creates the network when it
  is missing, attaches its own container to it (once per gateway process
  and network — a recreated gateway container re-attaches as users
  reconnect) and reaches the session host at its address on that
  network. `POST /session/recreate` removes the network together with the
  container; the idle reaper only stops containers, so the network stays
  with a stopped host.

Switching the mode needs no migration: a host that is on the wrong network
for the current mode is replaced on its user's next connect (audit event
`container.recreated`; volumes are kept, running processes are not). After
switching back to `shared`, the leftover `…-net` networks are removed with
`docker network rm` (list them with
`docker network ls --filter label=axn-term-user`).

What `per-user` needs:

- **The gateway's own container.** It attaches itself, so it must know
  which container it is: `SESSION_HOST_GATEWAY_CONTAINER` (name or id),
  else its hostname — docker and podman set that to the container id
  unless compose overrides `hostname:`. The gateway looks the container up
  at startup and **refuses to start** when the engine does not know it.
- **Engine permissions**: network inspect / create / connect / disconnect /
  remove and `GET /version`. Behind docker-socket-proxy that is the
  `NETWORKS` section — `AXN_DOCKER_PROXY_NETWORKS=1` in
  `deploy/compose.prod.yaml`, which lists the calls.
- **Enough address space.** Every account that has a container holds one
  bridge network (stopped hosts included), plus the compose networks.
  Docker's default address pools (`172.17.0.0/12` in /16s and
  `192.168.0.0/16` in /20s) give about **30 bridge networks per engine**;
  the next create fails with *"all predefined address pools have been
  fully subnetted"* and that user cannot connect. Add a pool of small
  subnets in `/etc/docker/daemon.json` and restart the engine before
  turning the mode on for more than a handful of users — a session
  network holds three addresses, so /28 is plenty:

  ```json
  { "default-address-pools": [
      { "base": "172.17.0.0/12", "size": 16 },
      { "base": "192.168.0.0/16", "size": 20 },
      { "base": "10.200.0.0/16", "size": 28 } ] }
  ```

  (4096 more networks.) Podman's default pools (`10.89.0.0/16` …
  `10.255.0.0/16` in /24s) already hold tens of thousands. The gateway's
  container also gets one interface per attached network.
- **Podman: direct API access.** Docker never forwards between two
  user-defined bridges. Podman (netavark) does unless the networks carry
  the `isolate` option, and its docker-compatible create call drops that
  option — so on podman the gateway creates the network through podman's
  own API (`POST /libpod/networks/create`, `isolate=true`). A
  docker-socket-proxy in front of podman blocks that path; `per-user` on
  podman therefore works only with the socket mounted into the gateway
  (as the dev scenario does). The gateway tells the engines apart by
  `GET /version` and refuses to start when it cannot read it.

The gateway is attached to every user network, so a session host can open
connections to the gateway's address on its network. The production
template binds the gateway to its `edge` address only, which keeps its
port unreachable from there; the dev scenario binds all interfaces, as it
did on the shared network.

## Container hardening

With `SESSION_HOST_HARDENING=1`, and unless `SESSION_HOST_DIND` or
`SESSION_HOST_PRIVILEGED` is on, a session host is created like the
hardened compose services:

| Session host runs as | Capabilities | Security options |
| --- | --- | --- |
| non-root (`PUID:PGID`, the production default) | all dropped, none added | `no-new-privileges` |
| root (`SESSION_HOST_USER=0:0`, needed for home/nix volumes) | all dropped, then `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `SETUID`, `SETGID`, `KILL`, `SYS_PTRACE` | `no-new-privileges` |
| DIND | all (`CapAdd ALL`), `seccomp=unconfined`, `ip_forward` — unchanged | — |
| privileged, or `SESSION_HOST_HARDENING` off (the default) | engine default + `SYS_PTRACE` — as before the setting existed | — |

The root-mode set is what the image's entrypoint
(`scenarios/axn-term-online/session-host/entrypoint.sh`) and the
session-host service do as root: create or rename the account and hand it
the home volume, the nix volume, the data dir and the control socket
(`CHOWN`, `FOWNER`); write the state dir and read inside the user's
0750 home (`DAC_OVERRIDE`); start everything of the user's through
`runuser`/`setpriv` (`SETUID`, `SETGID`); end PTY and `exec` process trees
(`KILL`); read the shell's `/proc/<pid>/cwd` (`SYS_PTRACE`). The user's
shell is an unprivileged account in both modes and never holds any of
them. Dropped from the engines' defaults: `NET_RAW`, `NET_BIND_SERVICE`,
`MKNOD`, `AUDIT_WRITE`, `SETFCAP`, `SETPCAP`, `FSETID`, `SYS_CHROOT`.

What the hardening breaks — leave `SESSION_HOST_HARDENING` off if you need it:

- **Setuid/setgid binaries and file capabilities do nothing** in the
  session (`no-new-privileges`): `sudo`, `su`, `newgrp`, `passwd`,
  `mount`, a `ping` that relies on its setuid bit or file capability. The
  stock image ships no `sudo` and gives the session user no password, so
  nothing it offers depends on them; a custom `SESSION_HOST_IMAGE` that
  hands users `sudo` stops working.
- **`AXN_SANDBOX_MODE=user` under a non-root session host** drops to the
  sandbox account with `sudo -n`, which is one of those binaries. Under a
  root-mode host it uses `setpriv` and keeps working.
- **Root-side steps of a custom image** (entrypoint, or anything else
  running as root in the container) that need a dropped capability: raw
  or packet sockets, `mknod`, `setcap`, `chroot`, binding ports below
  1024 where the engine does not allow that to everyone.

The setting applies when a container is created: existing session hosts
keep what they were created with until they are recreated
(`POST /session/recreate`, or `docker rm -f`).

At startup the gateway refuses `SESSION_HOST_DIND`/`SESSION_HOST_PRIVILEGED`
without a VM runtime (kata) unless `SESSION_HOST_ALLOW_UNSAFE_RUNC=1`, and
logs an `UNSAFE session host isolation` warning for a root session host
(`SESSION_HOST_USER` or `PUID` = `0`/`root`) without one: the entrypoint
and the session-host service then handle a user's input as root on the
host kernel. That combination is not refused — persistent home volumes
need it — but prefer kata or a rootless engine for it.

## Idle session hosts

Session hosts are created with restart policy `unless-stopped`, so without
this every account that ever connected would keep a container (default
4 GB / 2 CPUs) running forever. The gateway keeps a registry of open
proxied connections per user (`ConnectionRegistry`: `/ws`, `/cloud`,
`/ramphastos`, `/tasks`); the idle reaper (`IdleReaper`) stops a user's
container once that user has had **zero** open connections for
`SESSION_HOST_IDLE_TIMEOUT_MINUTES`.

- **Stopped, not removed.** The container, its home/nix volumes and the
  per-user data dir stay; the next connect starts the same container
  again (`container.started` in the audit trail) and waits for it to
  answer. Everything that was *running* in it is gone — shells, builds,
  agents, an inner dockerd — exactly as after a host reboot. That is why
  the default is a full day: a job left in a closed tab overnight
  survives. Lower it where memory matters more; set `0` to keep the old
  behaviour.
- **Only connections count.** A busy shell nobody is connected to is idle;
  an open browser tab with nothing running is not. `/remote` (mirrored
  desktops) does not involve session hosts and does not count.
- **Gateway restarts do not reap.** The registry is in memory; after a
  restart a user who has not reconnected counts as active at gateway start,
  so their container gets a full timeout from then.
- **No race with a connect.** A connection is registered before its
  container is ensured, and the reaper stops a container only while
  holding the same per-user lock as spawn/recreate, re-checking under it.
  A connect that arrives during a stop waits for it and starts the
  container again.
- The reaper looks every tenth of the timeout (between 30 s and 5 min) at
  the running containers that carry the `axn-term-user` label and this
  gateway's name for that user (`SESSION_HOST_PREFIX` + id) — in `shared`
  network mode only those on `SESSION_HOST_NETWORK`; in `per-user` mode
  there is no common network and the name alone decides. Containers of
  another stack are left alone. A stop sends SIGTERM, then SIGKILL after
  10 s.
- Engine API used: `GET /containers/json` and `POST /containers/<name>/stop`
  (see the socket-proxy notes in `deploy/compose.prod.yaml`).

## Audit trail

The gateway writes one JSON object per line to stdout for every event
below — logger category `AxnTerm.Audit`, level Information, pinned so the
`Warning` filter on framework logs and `Logging__LogLevel__*` settings do
not silence it. Every line has `"log":"audit"`, so a collector can split
the trail from the ordinary (plain-text) gateway log on the same stream.
`Audit__Enabled=false` turns it off.

```json
{"log":"audit","ts":"2026-12-22T07:30:15.250Z","event":"session.closed","sub":"0b1c…","user":"alice","userId":"alice","ip":"203.0.113.7","endpoint":"/ws","container":"axn-term-host-alice","connectionId":7,"connections":0,"durationMs":61500,"closeCode":4001,"closeReason":"pty-exited","closedBy":"host"}
```

| Event | When | Extra fields |
| --- | --- | --- |
| `session.opened` | A WebSocket on `/ws`, `/cloud`, `/ramphastos` or `/tasks` was accepted | `connectionId`, `connections` |
| `session.closed` | That WebSocket ended | `connectionId`, `connections`, `durationMs`, `closedBy` (`client`, `host`, `aborted`, `error`), `closeCode` + `closeReason` when the closing side sent a close frame, `detail` (exception type) on `error` |
| `session.failed` | An authenticated connect never reached its session host (spawn failed, client gone) | `connectionId`, `durationMs`, `detail` |
| `container.spawned` | A new session host was created for the connect | |
| `container.started` | A stopped session host (idle-reaped, engine restart) was started for the connect | |
| `container.recreated` | `POST /session/recreate` removed the caller's host, or a connect replaced an unusable one (other network, no secret) | `detail` |
| `container.reaped` | The idle reaper stopped a host | `idleSeconds`; no `sub`/`user`/`ip` — nobody asked |
| `admin.capabilities.changed` | `PUT /admin/users/{userId}/capabilities` changed a capability | `target` (the user changed), `detail` (`nixManaged=true`) |
| `remote.hello` | A `/remote` hub hello was accepted or denied | `detail` (`role=… accepted\|denied: reason`) |

Common fields: `ts` (UTC), `event`, `sub` (token subject), `user` (token
`preferred_username`), `userId` (the derived id that names container and
volumes — from the user name or from `sub`, see `SESSION_HOST_ID_SOURCE`;
`sub` and `user` are the token's claims in both modes, so every line maps
one to the other), `ip`, `endpoint`, `container`. Unset fields are omitted. `ip` is
the connection's address after the forwarded-headers handling above: the
real client only when the reverse proxy is listed in
`ForwardedHeaders:KnownProxies`/`KnownNetworks`, otherwise the proxy.

Never written: tokens, session-host secrets, query strings (`cmd`, `cwd`,
`access_token`), terminal input or output. Free text (`closeReason`, user
names) is JSON-escaped and cut at 256 characters, so an event is always
one line.

`/remote` connections are opened and closed inside the Ramphastos hub, not
in gateway code; the hello — where the gateway checks the token — is the
audited point. Its `ip` is best effort and its session id is not logged.

Sign-ins, failed logins and admin-console changes are recorded by Keycloak,
not the gateway: the production realm template enables login events
(90 days) and admin events — see [deployment.md](deployment.md#audit-logs).

## Gateway origin and token validation

Config keys (env form uses `__`, e.g. `Gateway__PublicBaseUrl`):

- `Gateway:PublicBaseUrl` — absolute http(s) URL clients reach the gateway
  at (e.g. `https://term.example.com/gw`). When set, `/.well-known/axn-term`
  advertises it verbatim when `Discovery:Endpoints` are not configured.
  Recommended for production.
- `ForwardedHeaders:KnownProxies` (IPs) / `ForwardedHeaders:KnownNetworks`
  (CIDRs), comma separated — the only peers whose `X-Forwarded-For/Proto/
  Host/Prefix` are honoured. Default: none (not even loopback); headers
  from anyone else are ignored, so the advertised origin cannot be
  spoofed. The `axn-term-online` scenario trusts the private ranges
  (override with `GATEWAY_TRUSTED_NETWORKS`) because Caddy fronts it.
- `Authentication:RequireHttpsMetadata` — default `true`: the JWKS/metadata
  must be fetched over HTTPS. Set `false` only for dev setups that reach
  Keycloak over plain http inside a private network (the scenario does).
- `Authentication:ValidAlgorithms` — comma-separated JWT `alg` allow list,
  default `RS256` (Keycloak's default realm algorithm).
- `Authentication:ClockSkewSeconds` — lifetime tolerance, default `30`
  (0–300).

`/remote` hello tokens must carry a `sub` claim; there is no fallback to
`preferred_username`.

## Browser origins and `/remote` limits

- `Cors__AllowedOrigins` — comma-separated browser origins allowed for
  CORS and for WebSocket upgrades on `/remote`, `/ws`, `/cloud`,
  `/ramphastos` and `/tasks` (other origins get `403`). Patterns are
  `scheme://host[:port]`; `*.` host prefix and `:*` port are wildcards;
  `*` alone allows every origin (the old behaviour). Requests with no
  `Origin` header (desktop/native clients, CLI) and same-origin requests
  (`Origin` host:port = `Host`) always pass. Unset, the default is the
  desktop webview (`tauri://localhost`, `http://tauri.localhost`,
  `https://tauri.localhost`), the mobile app (`https://localhost`,
  `capacitor://localhost`) and local dev (`http(s)://localhost:*`,
  `http(s)://127.0.0.1:*`, `http(s)://*.localhost:*`). A deployment whose
  web app runs on another origin than the gateway (public domain, LAN
  name/IP, tailnet) must list it; an explicit list replaces the defaults,
  so keep the Tauri/Capacitor entries in it.
- `RemoteAuthority__RateLimit__PermitsPerMinute` — per-client-IP limit on
  `/remote` (hub upgrades and `/remote/*` lookups), default `120`, `0`
  disables; over the limit answers `429`. Behind a reverse proxy the IP is
  the proxy's — all clients in one bucket — unless forwarded headers are
  honoured: the production template lists Caddy's fixed address in
  `ForwardedHeaders__KnownProxies`, the dev scenario trusts the private
  ranges.
- `RemoteAuthority__Diagnostics__MaxAccounts` (default `1000`) /
  `RemoteAuthority__Diagnostics__TtlMinutes` (default `1440`) — bounds of
  the in-memory hello history behind `/remote/status` (20 attempts per
  account; least recently written account evicted first). Failed hellos
  are recorded only when the token's signature verifies, so forged tokens
  cannot add entries.

## Container identity and secrets

Hosts only accept requests carrying the per-container secret the gateway
generates at create time (`AXN_SESSION_HOST_SECRET` in container env, sent
as `X-Axn-Session-Secret`). The entrypoint moves it into a root-only file
(`AXN_SESSION_HOST_SECRET_FILE`) before starting the host, so no PTY or
exec child inherits it. A host without the env refuses to start unless
`AXN_SESSION_HOST_INSECURE=1` (local runs only); the gateway recreates
pre-secret containers.

A user's **id** names their container (`<prefix>-<id>`), home and nix
volumes (`<volume prefix>-<id>`), data dir (`<DATA_MOUNT>/<id>`), per-user
network and capability entry (`/admin/users/<id>/capabilities`).
`SESSION_HOST_ID_SOURCE` selects where it comes from:

- **`username`** (default, so the volumes of existing deployments keep
  matching). The token's `preferred_username` when it is already clean
  ASCII (`[a-z0-9_-]`, a valid non-reserved Linux account name), else
  `<ascii-prefix>-<8 hex of sha256(name)>` so distinct names never share
  a container or home volume. A user name can be changed, and it can be
  given to someone else: **an account that is deleted and re-created
  under the same name — or a different person who is later given that
  name — gets the old container and the old home volume**, with
  everything in it.
- **`sub`** — recommended for every new deployment. The id is
  `u-<first 30 hex digits of sha256(sub)>` (120 bits; 32 characters that
  are valid as container, volume and account name whatever the identity
  provider puts into `sub`). Keycloak never changes or reassigns an
  account's `sub`, so a renamed user keeps their home and a reused name
  starts empty. The user name is still used for display and for the
  account inside the container (`/home/<name>`, the prompt), mapped the
  same way as above; a rename shows up there once the host is recreated.
  Tokens without `sub` are rejected — there is no fallback to the name.
  The price: ids are opaque (`docker ps` shows `axn-term-host-u-0dd5…`;
  the audit trail's `sub`/`user`/`userId` fields give the mapping), and
  they follow the realm — restoring Keycloak from a backup keeps them,
  re-creating the users does not.

Tokens without an identity claim are rejected in both modes.

### Moving an existing deployment to `sub`

The gateway does not migrate anything: after the switch every user gets a
new id and with it an **empty** home, until their old volumes are copied
over. Nothing is deleted — the old container and volumes stay under the
old id. Engines cannot rename a volume, so it is a copy. Per user, in a
maintenance window with the gateway stopped:

```bash
OLD=alice                                  # the id so far ("userId" in the audit trail)
SUB=3f2c9a1e-8b7d-4c6e-9f00-1a2b3c4d5e6f   # Keycloak: Users → the user → ID (the audit trail's "sub")
NEW=u-$(printf %s "$SUB" | sha256sum | cut -c1-30)

docker rm -f axn-term-host-$OLD            # the container is rebuilt on the next connect
for prefix in axn-term-home axn-term-nix; do   # your SESSION_HOST_HOME_VOLUME / _NIX_VOLUME prefixes
  docker volume inspect $prefix-$OLD >/dev/null 2>&1 || continue
  docker volume create --label axn-term-user=$NEW $prefix-$NEW
  docker run --rm -v $prefix-$OLD:/from:ro -v $prefix-$NEW:/to alpine cp -a /from/. /to/
done
[ -d "$DATA_MOUNT/$OLD" ] && mv "$DATA_MOUNT/$OLD" "$DATA_MOUNT/$NEW"   # if DATA_MOUNT is set
```

(On SELinux hosts add `--security-opt label=disable` to the copy
container.) Then rename the user's key from `$OLD` to `$NEW` in
`user-capabilities.json` in the gateway's state dir if they have an entry,
set `SESSION_HOST_ID_SOURCE=sub`, start the gateway and let the user
connect. The home is mounted at `/home/<user name>` as before, so paths
inside it stay valid. Once the user confirms their files are there, remove
the old volumes (`docker volume rm axn-term-home-$OLD …`) and, with
per-user networks, the old `axn-term-host-$OLD-net`. Accounts that never
connected need nothing. To go back, unset the setting: the old ids and
whatever was not removed are used again.

In `username` mode a name that looks exactly like a `sub` id
(`u-` + 30 hex digits) is hashed like other special names, so nobody can
register the id another account will get after the switch.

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
reattached — the user-facing "re-apply my environment" trigger. Spawns,
recreates and idle stops are serialized per user in the gateway
(StrictMode double-mounts race otherwise).

## Session sandboxing

Session PTYs, `exec` and the fs-* helpers can be confined behind a sandbox
(`Sandbox` in `apps/session-host/Sandbox.cs`; `sandbox.rs` on desktop —
both rewrite the spawned command, the PTY/fs layers never know):

- `AXN_SANDBOX_MODE=user` (desktop: `sandbox.mode: user` in config.yaml) —
  every spawn drops to `AXN_SANDBOX_USER` (default `axn-agent`): `setpriv`
  when the service is root, `sudo -n -H -u` otherwise (needs a NOPASSWD
  sudoers rule; the repo must be writable by that user, e.g. an ACL grant).
  Unix only — not on Windows.
- `AXN_SANDBOX_MODE=container` — every spawn becomes
  `docker exec [-it] -w <cwd> -e … <AXN_SANDBOX_CONTAINER> <cmd>`; mount the
  repo (and the state dir) at the same absolute path inside so resolved
  paths stay valid. PTY env crosses as `-e` pairs (a docker exec'd process
  never sees the client's env). Live cwd/foreground-process probes degrade:
  the registered pid is the docker client.
- `AXN_SANDBOX_MODE=off` (or unset) — no sandbox. `none`, `false` and `no`
  mean the same (what a YAML writer may turn a bare `off` into). Any other
  value (a typo such as `contaner`) fails closed: the session host refuses
  to start and logs the reason; on desktop that, or a `sandbox:` entry the
  config reader cannot interpret, fails every session spawn with the reason
  shown in the terminal, instead of starting an unconfined shell. On
  desktop `sandbox:` may be an indented mapping or one line
  (`sandbox: {mode: container, container: sbx}`); non-empty `AXN_SANDBOX_*`
  env vars win over config.yaml. Each sandboxed spawn logs its effective
  mode and target.
- `AXN_SANDBOX_ROOTS=a:b` — extra fs/exec path roots; the broker rejects
  resolved paths outside roots (default: session cwd + state dir) because
  fs-* ops bypass the kernel boundary (they run in the host process).
  Desktop fs access is already bounded by the fs-plugin scope;
  `plugin_exec` is deliberately unwrapped (plugins need host tools).

Container mode also takes a per-spawn override: `?container=<name>` on the
`/ws` handshake and a trailing `sandboxContainer` arg on the Ramphastos
`createPty` command (desktop: `sandbox_container` on `create_session`/
`create_subshell` — a sub-shell inherits its parent's when not given). That
is how workspaces pin sessions to their own container: the workspace's
context menu → "Sandbox container…" stores `sandbox.container` on the
workspace in `state.json`, the shell stamps it onto a session at spawn, and
every later PTY/exec/fs helper of that session `docker exec`s into it
(falling back to `sandbox.container`/`AXN_SANDBOX_CONTAINER`). The container
is user-managed — axn-term only execs into it, it never creates one; a
named-but-not-running container fails that session's spawn.

## The `/ws` protocol

Raw PTY frames plus JSON control messages: `resize`, `pause`, `resume`,
`fs-read`, `fs-write`, `fs-stat`, `fs-list`, `fs-mkdir`, `cwd`, `exec`,
`fg-process`, `session`. PTY output is always a binary frame, control is
always a text frame. `fg-process` reports the foreground pgrp leader comm
(host reads `/proc/<pid>/stat` tpgid → `/proc/<tpgid>/comm`; `null` while
the shell itself is foreground). The host closes `/ws` with code `4001`
(`pty-exited`) when the shell exits and the gateway forwards close codes
unchanged; `WsBackend` treats only `4001` as a session exit
(`PTY_EXITED_CLOSE_CODE`) — any other close keeps the session and prints a
"connection lost" notice (no auto-reconnect yet).

### Features

The host's first message is the hello
`{"type":"session","sessionId":"…","features":["flow-control"]}`.
`features` lists what the host understands beyond the base protocol; a host
without the field understands none of it. A client must not send a message
that belongs to a feature the host did not list: a host treats a text frame
with a `type` it does not know as terminal input and types it into the
shell (only unknown `fs-*` and `exec` are dropped). Clients ignore fields
and features they do not know.

### Output batching and flow control

Implemented by `PtyOutputHub` (`apps/session-host/PtyOutputHub.cs`), which
feeds every viewer of a PTY — its `/ws` connection and any Ramphastos
session mirroring it.

- **Batching.** The host reads whatever the PTY has ready into one batch
  (up to 64 KB) and hands it on the moment the PTY has nothing more — a
  keystroke echo is sent at once. Only inside a burst (output within 2 ms of
  the previous batch) does a batch collect for up to 2 ms, because a kernel
  PTY hands out about 4 KB per read. Batches that queue up behind a send in
  flight leave as one frame of up to 256 KB. The gateway relays a frame of
  that size as the single frame it received (`WebSocketProxy.HostBufferSize`).
- **Per-viewer queues.** Every viewer has its own queue and send loop, so a
  slow or paused one never delays another.
- **`pause` / `resume`** (feature `flow-control`): `{"type":"pause"}` and
  `{"type":"resume"}`, client → host, no reply. They apply to the sending
  connection only. While paused the host sends that connection no PTY
  output; keystrokes, `resize` and requests are handled as usual, so Ctrl-C
  reaches the shell. Repeating either is harmless; a new connection starts
  unpaused. Once the shell has exited, what is still queued (at most the
  queue bound) is sent regardless of a pause, followed by the `4001` close.
- **What happens to the PTY.** The host reads the PTY while at least one
  viewer can take output, meaning its queue holds less than 1 MB. When none
  can — the usual case being the only viewer, paused or on a slow link — the
  host stops reading, the kernel's PTY buffer fills and the producing
  program blocks in its write, as on a real terminal. Nothing is lost and
  nothing piles up in the host.
- **Several viewers.** The fastest viewer sets the pace: a paused or slow
  viewer does not stall the others. Its queue may grow to 4 MB; beyond that
  the oldest output is dropped for that viewer only. When it takes output
  again it first gets a notice in the stream (`CAN`, `SGR 0`, then
  `[axn-term: N KB of output skipped — this viewer fell behind]`) and then
  the newest output, unbroken. Its screen can be stale until the program
  repaints.

`WsBackend` implements the backend port's `pause`/`resume` with these
messages and sends them only after a hello that lists `flow-control`
(against an older host they do nothing, so the shell's 4 MB backlog pause
has no effect there, as before). `RemoteBackend` (Ramphastos streams) and
the Android local PTY have no pause yet.
