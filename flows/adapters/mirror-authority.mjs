// Flow-test authority: the "desktop" side of a mirrored session, run
// headless. Pairs with the embedded AxnTerm.Host like any device, then
// publishes session `axn/flow-authority` upstream via the real
// RemoteAuthority — the phone attaches to it exactly as it does to the
// desktop app. PTYs are real `script`-spawned shells on this machine, so
// keystrokes typed on the phone land in host processes.
//
//   node --experimental-strip-types flows/adapters/mirror-authority.mjs \
//     <hostBaseUrl> <pairLink> [sessionId]
//
// Prints "authority ready" once publishing. Kill with SIGTERM.

const { spawn } = await import("node:child_process");
const { RemoteAuthority } = await import(
  new URL("../../libs/session-backend/src/RemoteAuthority.ts", import.meta.url)
);
const { redeemPairLink, refreshEmbeddedToken, parsePairLink } = await import(
  new URL("../../libs/session-backend/src/pairLink.ts", import.meta.url)
);

const [baseUrl, linkArg, sessionId = "axn/flow-authority"] = process.argv.slice(2);
if (!baseUrl || !linkArg) {
  console.error("usage: mirror-authority.mjs <hostBaseUrl> <pairLink> [sessionId]");
  process.exit(2);
}

const link = parsePairLink(linkArg);
if (!link) {
  console.error("bad pair link");
  process.exit(2);
}

// ---- auth: redeem like a device, refresh like one too -----------------
const paired = await redeemPairLink(link, { name: "flow-authority", device: "flow" });
let tokens = {
  accessToken: paired.accessToken,
  refreshToken: paired.refreshToken,
  accessExpiresAt: Date.now() + paired.expiresIn * 1000,
};
const getToken = async () => {
  if (tokens.accessExpiresAt - Date.now() < 30_000) {
    try {
      tokens = await refreshEmbeddedToken(paired.origin, tokens.refreshToken);
    } catch {
      return tokens.accessToken; // stale beats none — hello will deny honestly
    }
  }
  return tokens.accessToken;
};

// ---- the PTY backend: real shells on this host ------------------------
class HostPtyBackend {
  procs = new Map();
  outputCbs = new Map();
  exitCbs = new Set();
  spawn(id, cmd) {
    // `script` wraps the child in a real PTY — the phone's xterm sees a
    // live shell, not pipe output.
    const p = spawn("script", ["-qefc", cmd ?? "sh -l", "/dev/null"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, TERM: "xterm-256color" },
    });
    p.stdout.on("data", (d) => {
      for (const cb of this.outputCbs.get(id) ?? []) cb(new Uint8Array(d));
    });
    p.on("exit", (code) => {
      this.procs.delete(id);
      for (const cb of this.exitCbs) cb(id, code);
    });
    this.procs.set(id, p);
    return true;
  }
  createSession(id) { return Promise.resolve(this.spawn(id)); }
  createSubshell(id, opts) { return Promise.resolve(this.spawn(id, opts?.command)); }
  write(id, data) { this.procs.get(id)?.stdin.write(typeof data === "string" ? data : Buffer.from(data)); }
  // The authority's applyEffectiveSize lands here — logged so the flow can
  // assert "a watching viewer shrinks the host PTY, leaving relaxes it".
  resize(id, cols, rows) {
    console.log(`[authority] resize ${id} ${cols}x${rows}`);
  }
  close(id) { const p = this.procs.get(id); if (p) { this.procs.delete(id); p.kill("SIGHUP"); } }
  onOutput(id, cb) {
    let s = this.outputCbs.get(id);
    if (!s) this.outputCbs.set(id, (s = new Set()));
    s.add(cb);
    return () => s.delete(cb);
  }
  onSessionExit(cb) { this.exitCbs.add(cb); return () => this.exitCbs.delete(cb); }
  getCwd() { return Promise.resolve(process.env.HOME ?? "/"); }
  getTty() { return Promise.resolve(null); }
  getForegroundProcess() { return Promise.resolve(null); }
  getDefaultShell() { return Promise.resolve(process.env.SHELL ?? "/bin/sh"); }
}

const backend = new HostPtyBackend();
const WORKSPACE = { id: "ws-flow", name: "desktop" };
const published = [];
const authority = new RemoteAuthority({
  url: `${paired.origin}/remote`,
  sessionId,
  getToken,
  backend,
  // The sidecar's /remote is a raw-WS ramphastos endpoint — no negotiate.
  webSocketOnly: true,
  meta: { kind: "desktop", window: "flow" },
  // The host's own geometry — the "owner claim". Without it an unclaimed
  // PTY has no effective size and 'relax' would never produce a resize.
  getPtySize: () => ({ cols: 200, rows: 50 }),
  onOpenSession: async ({ name, cwd, workspaceId }) => {
    const id = `flow-open-${Math.random().toString(36).slice(2, 8)}`;
    backend.createSession(id, { cols: 80, rows: 24 });
    published.push({
      id,
      name: name ?? "remote session",
      cwd: cwd ?? process.env.HOME,
      workspaceId: workspaceId ?? WORKSPACE.id,
      sessionId: id,
      kind: "session",
    });
    authority.reflectPtys(published, [WORKSPACE]);
    console.log(`[authority] openSession → ${id} (${name})`);
    return id;
  },
});

await authority.start();

// Seed one existing mirrored session — the phone must see it appear in
// its session list WITHOUT any click (that's the mirror merge working).
const seeded = "flow-seeded-shell";
backend.createSession(seeded, { cols: 80, rows: 24 });
published.push({
  id: seeded,
  name: "mirror-shell",
  cwd: process.env.HOME,
  workspaceId: WORKSPACE.id,
  sessionId: seeded,
  kind: "session",
});
authority.reflectPtys(published, [WORKSPACE]);

console.log(`authority ready: ${sessionId} on ${paired.origin} (device ${paired.deviceId})`);

// Claims lifecycle visibility for the flow: every console refresh dumps
// the claim set so adapter steps can assert "watching claims, leaving
// drops" with millisecond accuracy instead of TTL guesses.
let lastClaims = "";
authority.remoteConsole.subscribe(() => {
  const snap = authority.remoteConsole.get();
  const claims = JSON.stringify(snap.claims ?? {});
  if (claims !== lastClaims) {
    lastClaims = claims;
    console.log(`[authority] claims ${claims}`);
  }
});

const stop = async () => {
  try { await authority.disconnect(); } catch { /* fine */ }
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
