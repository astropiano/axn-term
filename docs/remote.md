# Remote — paired hosts, mirroring, and the rail

How the remote feature is *intended* to work, and how it is built. The UX
contract comes first — code that deviates from it is a bug, not a choice.

## The UX contract

Mental model: **ramphastos as X11-over-SSH**. Selecting a remote puts
that remote's UI on this screen — its workspaces, sessions, selection,
and plugin data render here; input travels back and drives the real
session on the host. It is a mirror of a UI that runs on the host, not
a second local model.

- **The rail's remote box is a context switcher.** Top is always the
  globe → the Remote view (pairing, host cards, settings — the
  *management* surface). As soon as one remote is paired, a `Local`
  entry plus one entry per paired remote host appear below it.
  Tapping an entry selects *which context you are working on*. It
  never spawns a session.
- **`Local` means THIS device's own model — not a remote view.** On
  the desktop it is the desktop's sessions; on the phone it is the
  phone's on-device PTYs (like a termux). Selecting `Local` detaches
  the mirror — its backend disconnects (dropping the viewer's
  viewport claims gracefully) and the state store swaps back to the
  local one. "Still kinda connected while on Local" is a bug, not a
  mode.
- **A selected remote's UI is the whole app.** Its workspaces and
  sessions fill the session panel *as theirs* — no ⇄ badges, no
  special stamps: you are looking at kado's model, exactly like a
  user sitting at kado sees it. Selecting a session, typing, opening
  tabs — all of it acts on the remote's shared model and PTYs.
- **Attach on select.** The full mirror attaches when the remote is
  selected (one full mirror at a time is fine). Independently of
  selection, every paired host keeps a lightweight **attention
  channel** — attention items only — so a remote you are not viewing
  can still badge its rail entry. *(Designed, not yet wired: today an
  unselected host's entry only marks channel health — attention comes
  from the attached mirror's console snapshot, i.e. the selected
  remote only.)*
- **Spawning follows the context.** With a remote selected, creating
  a session creates it *on that remote* through the shared model and
  it appears as a normal session — the `+` action is context-targeted,
  not a special remote mode. (`axn-session --remote <host>` remains
  the explicit out-of-context spawn.)
- **Pause viewport is an explicit control.** While mirroring, the
  local viewport follows the host's geometry so both screens agree.
  Pausing releases that constraint so the mirrored UI can render at
  full local width — no ghost session needed to relax it.
- **Selection is the one exception — it stays per-device.** The model
  syncs workspaces, sessions, plugin data, and PTY streams, but *not*
  which session each device is looking at: the desktop can be in
  session A while the phone works in session B of the same mirrored
  model. `MirrorStateStore` persists `selectedSessionId`/
  `selectedWorkspaceId` device-local (`axn-mirror:<id>` layout) — same
  as `main`; they never go upstream.
- **Local work is unaffected.** `Local` keeps its own store; a mirror
  attach swaps the state store, it does not merge local rows into the
  remote model. Switching back restores the local model untouched.
- **Reachability is a marked state, not a wall.** A connecting remote
  shows its state on *its* rail entry; an unreachable remote is marked
  down. The rest of the UI stays usable — no fullscreen gates.
  Deleting every session leaves an empty state, not a blocker.

### How this relates to `main`

`main` had no context switching: one direction — a device *shared*
(published as authority), other devices attached and *worked through
the mirror* (typed input did travel; the "Sessions (n)" picker chose
between several published authority sessions). What the branch adds:
bidirectionality (any device can publish and/or mirror), the Local ↔
remote context switch, pairing via sidecar on the LAN, and the
attention channel independent of selection (spec above — pending).
What it removes: the
ghost-session width hack — explicit pause replaces it.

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
Every plain "New session" in a mirrored context goes the same way, in the
browser too. The host opens it in the background; the device that asked
selects it once the replica brings it, unless the user picked another
session meanwhile, and shows the reason if the host refuses. Arguments:
name, cwd, workspace id and, only when chosen, a JSON string with `shell`,
`mainView` and `acpCommand` — older hosts ignore it and open their default.

Sub-shells work the same way with `/vm/openSubShell` (id, session id,
command, cwd, label, agent, cols, rows). The viewer picks the id
(`sh-<uuid>`) and shows the tab at once as `pending`, which survives the
replica merge; the host adds it to its model without activating it, starts
it hidden in the size of the viewer and answers once it runs. Only then
does the viewer open the stream, so typed input is not lost. The id of an
exited sub-shell runs it again. `/vm/closeSubShell` closes the tab in the
host's model — `/vm/closePty` still only takes a terminal out of the mirror.
A host that can do this publishes `opensSubShells`; without it the viewer
opens no tab and says so.

**Opening a remote writes nothing to its shared settings.** Icons
(`app:icons`), plugin switches (`app:axn-plugins`) and rail order
(`app:axn-rail`) are published by the host; a mirror sends one only when
the user changes it there, as the host's current value plus that change.
Until the replica has arrived the mirror shows an empty stand-in
(`WindowState.connecting`), which is never saved or published. The rail
order is a bare list on the wire; readers also accept `{ order }`.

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
- Refresh tokens rotate on every use. If the answer got lost, the old
  token returns the same successor again — until the successor, or an
  access token issued with it, was used. From then on the old one counts
  as stolen and unpairs the device; for the first minute it is only
  refused (409), so two windows sharing a keychain can converge.
- Mobile pairing UI lives in the Remote view (`MobilePairingSection`) —
  the rail icon must therefore be visible even with zero pairings.
- Device identity (`dev` claim) is minted at pairing; the host dedupes
  re-pairings of the same device.

## Surfaces

- **Rail** (`RemoteRailItem` in `session-plugins/remoteLink.tsx`): the
  globe toggles the Remote view; below it the host-entry box — `Local`
  plus paired hosts — each a context switch as described above. The
  selected context's entry carries the accent state; entries show
  health dots (channel state for unselected hosts) and — once the
  attention channel lands — attention dots for hosts you aren't
  viewing. Platforms without the selection seam (desktop today)
  render the entries disabled.
- **Session panel**: while a remote is selected it shows *that
  remote's* workspaces and sessions — the mirrored model, plain rows
  (no ⇄ stamp inside a mirrored context; the stamp only distinguishes
  sessions routed to a non-selected host). Selecting a row attaches
  the terminal over the pty stream; the choice stays device-local (the
  desktop keeps whatever session it had).
- **Remote view** (`RemoteConsoleView`, parts in `app/pageParts.tsx`): the
  management surface, read top to bottom — a headline that says whether
  this device is shared, then *who can reach it* and *what it can reach*:
  - **This device** (desktop): one row per way in, each with a switch —
    **Direct** (hosting: address, **Pair a device** with QR, link and
    expiry, auto-start) and **Through a server** (publishing: state,
    sign-in, the server's error, setup). `data-publish` / `data-host` on
    the card carry the state for flow tests.
  - **Viewing now**: live viewers and how many sessions each has open.
    A viewer id is not a paired-device id, so the two lists stay apart.
  - **Paired devices**: the roster, those in use first, each with
    Revoke; past authorizations fold under History. Revoking takes effect
    at once: the host ends the device's open shells and `/remote`
    connections and refuses its access tokens. Other devices stay
    connected.
  - **Hosts**: paired hosts with state and **Open session**; address,
    ids, publish state and Forget sit behind the row's chevron.
  - Clients (web/phone) get where they are attached, pause-viewport in
    the header, and on mobile **Add a computer** (Wi-Fi, QR, address).
- **Session rows**: `remote`-stamped sessions render `⇄ <host>` in the
  meta line and route to that host's backend — visible only where the
  shared model doesn't already *be* the UI (e.g. rows attached to a
  non-selected host).
- **Multiple viewers** (phone + browser on one host): each attaches with
  its own device-stable `viewerId` — own stream, own claim, own roster
  row. Attach replay comes from `ptyTail`: the host's mounted-xterm
  scrollback when available, else the authority's rolling 64 KB output
  tail (PtyHost.TailSnapshot semantics — filled from birth so a second
  viewer never opens black). A dead stream's close drops only its own
  claims; other conns keep watching.

## Viewport claims — only the visible view pins geometry

A mirrored terminal shares the host's real PTY. Whoever is *watching*
that session reports their geometry as a **claim**; the PTY's effective
size is the **minimum over all claimants** — the host's own terminal is
one claimant like any viewer (`claimOwnerSize`, so a local relayout can
never fight a remote claim — the "sometimes the smallest wins" flicker).

- `/vm/resizePty` from a client is a **claim tagged with its viewerId**,
  not a size command (`RemoteBackend.resize`). It only fires while the
  terminal is visible (`pushSize` in the terminal views).
- The authority publishes the real size of every watched PTY
  (`/ptySizes`), and each device, the host's own window included, draws
  the terminal in it (`SessionBackend.onPtySize`, `ptyFit.ts`): output
  wrapped for a phone damages lines on a wider screen. What a device
  claims stays the size its container fits, never the smaller size it
  draws in. Older apps ignore the field and draw at their own width.
- Hiding or unmounting the view **drops the claim**
  (`releasePty` → `/vm/unclaimViewport`) and the host PTY relaxes back
  to the remaining claimants' size. A device watching *nothing* leaves
  no claim — nothing pinned.
- A dead client never unclaims — claims expire with the viewer
  liveness sweep (~30s), and a viewer's claim on a terminal goes with its
  last stream for it (`streamViewers`; two tabs of one browser share the
  viewer id). When publishing stops, every terminal gets the owner's size
  back.
- **Pause viewport** drops *every* claim this device holds in one call
  (`/vm/pauseViewport`), so this device no longer narrows the others
  — the explicit relax, no ghost session needed. Resume re-asserts the
  still-mounted claims, each at its own size; so does a reconnect.
- Remote-spawned PTYs (created via `/vm/openSession`) take the caller's
  geometry directly — claims don't apply to them.
- The repaint nudge (`nudgePtyRedraw`, shrink one row + restore so the
  program repaints on SIGWINCH) **cannot ride `resize` under claims** —
  clamped to the effective size, neither write moves the real PTY and no
  SIGWINCH fires. Both sides route through `backend.nudgePty` instead:
  locally `arbitratedBackend` → `authority.pokePty` pokes the real PTY at
  the effective size; remotely `RemoteBackend.nudgePty` → `/vm/pokePty`.
  Absent the capability the caller falls back to raw resizes (correct on
  unshared PTYs).

## Connection loss

A lost connection never ends a terminal; only the stream reasons
`exited[:code]`, `closed` and `gone` do. After `authority offline`,
`authority replaced` or `lost` the viewer keeps the terminal, queues input,
and pulls the stream again (tail first) once the desktop publishes it.

- The viewer does not let the client library reconnect in place: it opens
  a new session with a fresh token. A restarted hub numbers its streams
  from 1 again, so a stream id is only valid on the connection it came
  from — the authority forgets its streams on a drop for the same reason.
- The hub keeps the streams of a viewer that left. A viewer closes its own
  on `disconnect()` and closes leftovers after a reconnect; the authority
  closes those of a viewer without a heartbeat for 2 minutes. It does so
  only for clients that announced (4th argument of `/vm/reportViewer`) that
  they pull a `lost` stream again — older ones would end the session.
- The console state is `reconnecting` for the first seconds, then `closed`
  with an `errorKind`, until the desktop answers. It is never `idle` while
  a desktop we were attached to is gone.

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
