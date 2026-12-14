# Remote — paired hosts, mirroring, and the rail

How the remote feature is *intended* to work, and how it is built. The UX
contract comes first — code that deviates from it is a bug, not a choice.

## The UX contract

- **The rail's remote box is a context switcher.** It lists `Local` plus
  one entry per paired remote host we can connect to. Tapping an entry
  selects *which remote you are currently working on* — it never spawns
  a session. Tapping `Local` returns to working on this machine.
- **Selection, not spawning.** "Working on a remote" means the UI shows
  that remote's state: its sessions (⇄-stamped rows in the session
  drawer), its connection health, its viewers — surfaced through the
  Remote view. A remote can be connected in the background while you work
  elsewhere; switching back is one tap, no reconnect.
- **Multiple remotes can be connected at once.** Selection picks the one
  you're looking at; it does not tear down the others.
- **Spawning is explicit.** Creating a session *on* a remote host is a
  deliberate action: the "Open remote session" button on the host's card
  in the Remote view, or `axn-session --remote <host>`. Never a side
  effect of navigation.
- **Reachability is a marked state, not a wall.** A remote that is
  connecting shows "Connecting…" on *its* sessions/rail entry only; an
  unreachable remote is marked down. The rest of the UI — local tabs,
  other remotes, rail, settings — stays usable. No fullscreen connecting
  or loading gates. Deleting every session leaves an empty state, not a
  blocker.

## What a "remote" is

Two independent axes per paired host:

1. **Accepting connections** — the host answers `/ws` shells: a
   `remote`-stamped session row spawns a private PTY on that machine and
   routes its traffic through `RoutingBackend`/`remoteBackendFor(hostId)`.
2. **Publishing the model** — the host runs a `RemoteAuthority` on its
   `/remote` ramphastos endpoint: one shared session/workspace model that
   every paired device mirrors. This is the "the same sessions on all my
   devices" mode.

A paired client discovers which axis a host offers via `/remote/sessions`:

- **Hosts that publish** (the desktop) → the client attaches a
  `RemoteBackend` as a *controller* of the authority session and mirrors:
  its workspace/session list IS the host's shared model (`attachOnly`
  state store — the client never spawns a local row for mirrored hosts;
  `axn-mirror:<sessionId>` state).
- **Hosts that only accept** (a bare sidecar) → the client keeps its own
  model and marks host-spawned sessions `remote`, routed to a per-host
  `WsBackend` on `/ws`.

Spawning on a *mirrored* host can't attach a client-side pty (the model
owns sessions), so `openSession({remote: mirrorHostId})` invokes
`/vm/openSession` on the authority — the host opens a real session and it
lands in the shared model on every device via the replica merge.

## Where the hub lives

Two hub deployments, same protocol:

- **Deployed gateway** (`apps/gateway`, OIDC-secured `/remote`): desktop
  publishes via `remoteAuthorityUrl`; web viewers attach to the same hub
  authenticated as the same account (`sub`). This is the classic path —
  no sidecar anywhere.
- **Embedded sidecar** (`apps/host`, `AxnTerm.Host`): "Share this device"
  runs it next to the app — pairing (`/pair-issue`, `/pair`, `/token`),
  discovery (`/.well-known/axn-host`), and the `/remote` hub on the
  device itself. The desktop self-pairs over loopback (a `self` roster
  entry, hidden from UI) and points its publish axis at the sidecar, so
  LAN pairing mirrors without any external server. Pair links carry the
  host's identity key + TLS SPKI pin; mobile pins the cert natively
  (`PinnedTransport`) — no OS trust store.

## Pairing and identity

- `remoteDevices[]` roster (`RemoteDeviceRef`: hostId, deviceId, url,
  name, spki); `pairedDevices()` folds in the legacy singular
  `remoteDevice`. `self` entries (publish-while-hosting) stay out of the
  rail and `--remote` roster.
- Each pairing's refresh token sits in the keychain
  (`host-refresh-<hostId>`); `remoteAuth.getAccessToken(hostId)` mints
  per-host JWTs; `forgetDevice(hostId)` removes one pairing.
- Mobile pairing UI lives in the Remote view (`MobilePairingSection`) —
  the rail icon must therefore be visible even with zero pairings.
- Device identity (`dev` claim) is minted at pairing; the host dedupes
  re-pairings of the same device.

## Surfaces

- **Rail** (`RemoteRailItem` in `session-plugins/remoteLink.tsx`): the
  globe toggles the Remote view; below it the host-entry box — `Local`
  plus paired hosts — each a context switch as described above. The
  entry owning the *selected session's* host carries the accent state;
  entries show health dots (attention items / broken channel).
- **Remote view** (`RemoteConsoleView`): the remote console snapshot —
  host name/state, authority sessions (when several desktops publish),
  "This device" (publish state on the host / viewer role on clients),
  paired host cards (per-host auth, forget, **Open remote session**),
  connected viewers, mobile pairing. Long-press a session row shows the
  remote host chip.
- **Session rows**: `remote`-stamped sessions render `⇄ <host>` in the
  meta line and route to that host's backend; mirror-stamped rows belong
  to the shared model.

## Invariants to not regress

- `platform` is rebuilt when mirror discovery lands —
  `remoteMirroring`/`remoteMirrorHostId`/`remoteConsole`/`stateStore`
  flip late. Any hook closing over `platform` MUST list it as a dep (the
  "tap remote → black screen → local" bug was a stale `useCallback`
  platform in `openSession`).
- Mirror discovery retries — a transient failure must not disable
  mirroring for the app's lifetime.
- PTY pins must be registered before the app mounts; `pinnedFetch`
  silently falls back to untrusted fetch when they aren't.
- `/vm/*` invokes from a client ride the hub's controller role; viewer
  role invokes are refused by design.
- `/remote`, `/pair`, `/token` are rate-limited per client IP
  (see state-and-config.md → Remote publishing for env vars, OIDC,
  and the embedded host's full surface).
