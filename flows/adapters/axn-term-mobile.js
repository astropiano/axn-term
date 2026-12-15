/**
 * axn-term-mobile — flow-test adapter driving the REAL Android app inside
 * an emulator via Playwright's `_android` WebView attachment (CDP). The
 * phone pairs with a bare AxnTerm.Host (`AXN_HOST_DLL`) over the pinned
 * https path, so every step exercises the native OkHttp transport plugin:
 *
 *   prepare      — find/boot the emulator, install the APK, wipe app data
 *   hostStart    — spawn AxnTerm.Host.dll with a temp state dir
 *   hostPairIssue— mint an axn-term://pair# link via the admin token
 *   appLaunch    — launch the app, attach the WebView page
 *   pairViaLink  — type the pair link into ConnectScreen, redeem it
 *   remoteSession— open a remote PTY through the pinned wss socket and
 *                  prove write→host round-trip via a marker file
 *   close        — stop app + host
 *
 * Needs: ANDROID_HOME (falls back to ~/android-sdk), a running emulator or
 * AXN_TERM_AVD to boot, and `dotnet build apps/host` for the dll.
 */
import { spawn, execFileSync } from "node:child_process";
import {
  chmodSync, existsSync, mkdtempSync, openSync, readFileSync, writeFileSync,
} from "node:fs";
import { join, isAbsolute, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const PKG = "dev.axnterm.mobile";
const DEFAULT_APK = resolve(
  __dirname, "../../apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk",
);
const DEFAULT_HOST_DLL = resolve(
  __dirname, "../../apps/host/bin/Debug/net10.0/AxnTerm.Host.dll",
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function androidHome() {
  const home = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
  if (home) return home;
  const guess = join(homedir(), "android-sdk");
  if (existsSync(guess)) return guess;
  throw new Error("ANDROID_HOME unset and ~/android-sdk not found");
}

function adb(...args) {
  return execFileSync(join(androidHome(), "platform-tools", "adb"), args, {
    encoding: "utf8",
    timeout: 30_000,
  }).trim();
}

function emulatorBin() {
  return join(androidHome(), "emulator", "emulator");
}

async function findFreePort() {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => res(port));
    });
    srv.on("error", rej);
  });
}

/** Serial of the first emulator (or AXN_TERM_ANDROID_SERIAL). */
function deviceSerial(env) {
  if (env.AXN_TERM_ANDROID_SERIAL) return env.AXN_TERM_ANDROID_SERIAL;
  const lines = adb("devices").split("\n").slice(1)
    .map((l) => l.split("\t"))
    .filter(([serial, state]) => serial && state === "device");
  const emu = lines.find(([s]) => s.startsWith("emulator-")) ?? lines[0];
  if (!emu) throw new Error("no adb device attached");
  return emu[0];
}

async function waitBooted(serial, timeoutMs = 240_000) {
  adb("-s", serial, "wait-for-device");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (adb("-s", serial, "shell", "getprop", "sys.boot_completed").trim() === "1") return;
    } catch { /* booting */ }
    await sleep(3000);
  }
  throw new Error(`emulator ${serial} never finished booting`);
}

/** Attach Playwright to the app's WebView; returns a Page. */
async function appPage(env, timeoutMs = 90_000) {
  process.env.ANDROID_HOME ??= androidHome();
  process.env.ANDROID_SDK_ROOT ??= androidHome();
  const { _android } = await import("playwright-core");
  const serial = deviceSerial(env);
  const devices = await _android.devices();
  const serials = await Promise.all(devices.map(async (d) => await d.serial()));
  const device = devices[serials.indexOf(serial)];
  if (!device) {
    throw new Error(`Playwright sees no adb device '${serial}' (saw: ${serials.join(", ") || "none"})`);
  }
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const wv = await device.webView({ pkg: PKG });
      return await wv.page();
    } catch (e) {
      last = e;
      await sleep(1000);
    }
  }
  throw new Error(`no WebView for ${PKG}: ${last?.message ?? "timeout"}`);
}

/** On the phone layout the session panel is a closed drawer — open it. */
async function openSessionPanel(page) {
  const closed = await page.locator('[data-sidebar="closed"]').count();
  if (!closed) return;
  // Two toggles exist (rail + titlebar overlay) — the overlay is hidden
  // on mobile, so click whichever is visible.
  const toggle = page.locator("button[aria-expanded]:visible").first();
  await toggle.click();
  await page.waitForSelector('[data-sidebar="open"]', { timeout: 10_000 });
}

/** Close the session panel drawer — on mobile the open drawer's backdrop
 *  covers even the rail, so the real gesture is tapping the backdrop. */
async function closeSessionPanel(page) {
  if (!(await page.locator('[data-sidebar="open"]').count())) return;
  const backdrop = page.locator("div.fixed.inset-0.z-30");
  if (await backdrop.count()) {
    await backdrop.click({ position: { x: 10, y: 10 } });
  } else {
    await page.locator("button[aria-expanded]:visible").first().click();
  }
  await page.waitForSelector('[data-sidebar="closed"]', { timeout: 10_000 });
}

function hostLog(env) {
  const f = join(env.AXN_TERM_STATE_DIR, "host.log");
  try {
    const lines = readFileSync(f, "utf8").split("\n").filter(Boolean);
    return `last ${Math.min(lines.length, 8)} lines of ${f}:\n${lines.slice(-8).join("\n")}`;
  } catch {
    return `no host log at ${f}`;
  }
}

/** Mint a one-time pair link against the running host (admin token file). */
async function issuePairLink(env) {
  if (!env.AXN_TERM_HOST_URL) throw new Error("AXN_TERM_HOST_URL not set — run hostStart first");
  const tokenPath = join(env.AXN_TERM_STATE_DIR, "host", "admin-token");
  let admin;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try { admin = readFileSync(tokenPath, "utf8").trim(); break; } catch { await sleep(300); }
  }
  if (!admin) throw new Error(`admin token never appeared at ${tokenPath}`);
  const res = await fetch(`${env.AXN_TERM_HOST_URL}/pair-issue`, {
    method: "POST",
    headers: { "X-Axn-Host-Admin": admin },
  });
  if (!res.ok) throw new Error(`pair-issue failed (${res.status}): ${await res.text()}`);
  const issued = await res.json();
  if (!issued.link?.startsWith("axn-term://pair#")) {
    throw new Error(`unexpected pair-issue payload: ${JSON.stringify(issued)}`);
  }
  return issued.link;
}

export async function run(step, env) {
  const action = step.args?.action ?? "";
  switch (action) {
    case "prepare": {
      // Emulator: running already, or boot AXN_TERM_AVD headless.
      let serial;
      try {
        serial = deviceSerial(env);
      } catch {
        const avd = env.AXN_TERM_AVD;
        if (!avd) throw new Error("no adb device — start an emulator or set AXN_TERM_AVD");
        const child = spawn(emulatorBin(),
          ["-avd", avd, "-no-window", "-no-audio", "-no-metrics", "-no-snapshot-save"],
          { detached: true, stdio: ["ignore", "ignore", "ignore"] });
        child.unref();
        serial = "emulator-5554";
      }
      env.AXN_TERM_ANDROID_SERIAL = serial;
      await waitBooted(serial);
      // Fresh app state: install the APK, then wipe its data for a clean
      // pairing screen.
      const apk = env.AXN_TERM_MOBILE_APK ?? DEFAULT_APK;
      if (existsSync(apk)) {
        try {
          adb("-s", serial, "install", "-r", apk);
        } catch (e) {
          // A previous install signed by another dev machine's debug key
          // can't be updated in place — replace it.
          if (!String(e).includes("INSTALL_FAILED_UPDATE_INCOMPATIBLE")) throw e;
          adb("-s", serial, "uninstall", PKG);
          adb("-s", serial, "install", apk);
        }
      }
      adb("-s", serial, "shell", "pm", "clear", PKG);
      return `emulator ready (${serial}) — app data cleared`;
    }

    case "hostStart": {
      const rel = env.AXN_HOST_DLL ?? DEFAULT_HOST_DLL;
      const dll = isAbsolute(rel) ? rel : resolve(__dirname, "../..", rel);
      if (!existsSync(dll)) {
        throw new Error(`host dll not found: ${dll} — run: dotnet build apps/host`);
      }
      env.AXN_TERM_STATE_DIR = mkdtempSync(join(tmpdir(), "axn-host-mobile-"));
      const port = await findFreePort();
      env.AXN_TERM_HOST_URL = `http://127.0.0.1:${port}`;
      const logPath = join(env.AXN_TERM_STATE_DIR, "host.log");
      const child = spawn("dotnet", [dll], {
        env: {
          ...process.env,
          AXN_STATE_DIR: env.AXN_TERM_STATE_DIR,
          AXN_HOST_PORT: String(port),
          DOTNET_ROLL_FORWARD: "LatestMajor",
        },
        // stderr must NOT be inherited — the detached host would hold the
        // adapter's stderr pipe open and the runner would hang on step end.
        detached: true,
        stdio: ["ignore", openSync(logPath, "w"), openSync(logPath, "a")],
      });
      child.unref();
      writeFileSync(join(env.AXN_TERM_STATE_DIR, "host.pid"), String(child.pid), { mode: 0o600 });
      const deadline = Date.now() + 30_000;
      let doc;
      while (Date.now() < deadline) {
        try {
          const res = await fetch(`${env.AXN_TERM_HOST_URL}/.well-known/axn-term`);
          if (res.ok) { doc = await res.json(); break; }
        } catch { /* booting */ }
        await sleep(500);
      }
      if (!doc) throw new Error(`host never answered on ${env.AXN_TERM_HOST_URL} ${hostLog(env)}`);
      return `host up on ${env.AXN_TERM_HOST_URL} (host ${doc.host?.id ?? doc.id ?? "?"})`;
    }

    case "hostPairIssue": {
      env.AXN_TERM_PAIR_LINK = await issuePairLink(env);
      return "pair link issued";
    }

    // The mirrored-host half of the story: a real RemoteAuthority on this
    // machine publishes `axn/flow-authority` upstream with live `script`-
    // spawned PTYs — the phone sees what it sees with the desktop app.
    case "authorityStart": {
      if (!env.AXN_TERM_HOST_URL) throw new Error("AXN_TERM_HOST_URL not set — run hostStart first");
      const link = await issuePairLink(env);
      const harness = resolve(__dirname, "mirror-authority.mjs");
      const logPath = join(env.AXN_TERM_STATE_DIR, "authority.log");
      const child = spawn(
        "node",
        ["--experimental-strip-types", harness, env.AXN_TERM_HOST_URL, link],
        {
          env: { ...process.env },
          detached: true,
          stdio: ["ignore", openSync(logPath, "w"), openSync(logPath, "a")],
        },
      );
      child.unref();
      writeFileSync(join(env.AXN_TERM_STATE_DIR, "authority.pid"), String(child.pid), { mode: 0o600 });
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        try {
          const log = readFileSync(logPath, "utf8");
          if (log.includes("authority ready")) {
            return `authority publishing axn/flow-authority — ${log.trim().split("\n").pop()}`;
          }
        } catch { /* log not flushed yet */ }
        if (child.exitCode !== null) {
          throw new Error(`authority harness died: ${hostLog(env)}`);
        }
        await sleep(500);
      }
      throw new Error(`authority never published — ${hostLog(env)}`);
    }

    case "appLaunch": {
      const serial = deviceSerial(env);
      adb("-s", serial, "shell", "am", "force-stop", PKG);
      adb("-s", serial, "shell", "monkey", "-p", PKG, "-c", "android.intent.category.LAUNCHER", "1");
      const page = await appPage(env);
      // Unpaired boots into the local shell — the pairing UI lives in the
      // Remote view behind the globe rail item (aria-label is the plugin
      // title, not localized).
      const remoteRail = page.locator('button[aria-label="Remote"]').first();
      await remoteRail.waitFor({ timeout: 30_000 });
      await remoteRail.click();
      await page.waitForSelector('input[inputmode="url"]', { timeout: 30_000 });
      return `app launched — Remote pairing view showing`;
    }

    case "pairViaLink": {
      const link = env.AXN_TERM_PAIR_LINK;
      if (!link) throw new Error("AXN_TERM_PAIR_LINK not set — run hostPairIssue first");
      const page = await appPage(env);
      await page.fill('input[inputmode="url"]', link);
      await page.click("button[type=submit]");
      // pair → saveServer → location.reload(): wait for the roster seed
      // to land — proof the pinned plugin path redeemed (not a WebView
      // fetch fallback). Survives the reload because waitForFunction
      // re-evaluates on the new document.
      await page.waitForFunction(
        () => !!JSON.parse(localStorage.getItem("axn-term:settings") ?? "{}").remoteDevice?.hostId,
        undefined,
        { timeout: 30_000 },
      );
      // The roster seed lands before location.reload() — read it on the
      // reloaded page, retrying across the navigation boundary.
      let dev = null;
      const devDeadline = Date.now() + 30_000;
      while (Date.now() < devDeadline) {
        try {
          dev = await page.evaluate(() => {
            const s = JSON.parse(localStorage.getItem("axn-term:settings") ?? "{}");
            return s.remoteDevice ?? null;
          });
          if (dev?.hostId) break;
        } catch { /* navigation in flight */ }
        await sleep(400);
      }
      if (!dev?.hostId) throw new Error("paired but remoteDevice missing from settings");
      if (!dev.spki) throw new Error(`paired but no SPKI pin stored: ${JSON.stringify(dev)}`);
      env.AXN_TERM_MOBILE_HOST_ID = dev.hostId;
      return `paired to ${dev.url} as ${dev.deviceId} (pin stored)`;
    }

    // Mirror attach: the seeded session must appear in the phone's session
    // list WITHOUT any click — the replica merge lands it, stamped remote.
    // On the phone layout the session panel is a closed drawer — open it
    // first via the rail's panel toggle.
    case "mirrorSee": {
      const page = await appPage(env);
      await openSessionPanel(page);
      await page.waitForSelector("text=mirror-shell", { timeout: 60_000 });
      // The remote stamp renders as the row's '⇄ <host>' meta line.
      const remoteRows = await page.locator("text=/^⇄ /").count();
      if (remoteRows < 1) {
        throw new Error("mirror-shell visible but no ⇄ remote badge — the session isn't stamped remote");
      }
      return `mirrored session visible: 'mirror-shell' + ${remoteRows} ⇄-stamped row(s)`;
    }

    // Local work on the PHONE: rename this device's workspace to "phone"
    // through the real UI (long-press menu → Rename → inline input). The
    // later context assertions lean on the distinct name — the mirrored
    // context must show the authority's "desktop" instead.
    case "renameLocalWs": {
      const page = await appPage(env);
      await openSessionPanel(page);
      const wsHeader = page
        .locator('div[data-tip*="right-click for options"]')
        .first();
      await wsHeader.waitFor({ timeout: 15_000 });
      // The real mobile gesture: press-and-hold (600ms) opens the menu —
      // a synthetic 'contextmenu' event doesn't reach React's handler here.
      const wsBox = await wsHeader.boundingBox();
      await page.mouse.move(wsBox.x + wsBox.width / 2, wsBox.y + wsBox.height / 2);
      await page.mouse.down();
      await sleep(750);
      await page.mouse.up();
      const rename = page.locator("button[data-ws-rename]").first();
      await rename.waitFor({ timeout: 10_000 });
      await rename.click();
      const input = wsHeader.locator("input");
      await input.waitFor({ timeout: 10_000 });
      await input.fill("phone");
      await input.press("Enter");
      await page
        .locator('div[data-tip^="phone (drag to reorder"]')
        .waitFor({ timeout: 10_000 });
      // belt: the header now names the phone's own workspace
      const renamed = await page
        .locator('div[data-tip*="right-click for options"]')
        .filter({ hasText: "phone" })
        .count();
      if (!renamed) {
        throw new Error("workspace header never showed 'phone' after rename");
      }
      await closeSessionPanel(page);
      return "local workspace renamed to 'phone'";
    }

    // The rail host entry is a context switcher (docs/remote.md): tapping
    // it selects that remote — the mirror attaches and the remote's OWN
    // session model fills the drawer as plain rows (the selected remote's
    // sessions are unstamped — you are looking at its UI, not a copy).
    // It never spawns.
    case "railSelect": {
      const page = await appPage(env);
      const btn = page.locator('button[data-tip]:has(svg.lucide-server)').first();
      await btn.waitFor({ timeout: 30_000 });
      await btn.click();
      // The remote's model lands in the drawer — the seeded session row
      // appears as a PLAIN row (no ⇄ badge inside the mirrored context)
      // under the AUTHORITY's workspace ("desktop") — the phone's own
      // "phone" workspace must be gone: this is kado's model, not a merge.
      await openSessionPanel(page);
      await page.locator('div[data-tip="mirror-shell"]').first().waitFor({ timeout: 60_000 });
      const stamp = await page
        .locator('div[data-tip="mirror-shell"]:has-text("⇄")')
        .count();
      if (stamp > 0) {
        throw new Error("mirror-shell carries a ⇄ badge — the selected remote should render unstamped");
      }
      const wsHeaders = page.locator('div[data-tip*="right-click for options"]');
      await wsHeaders.filter({ hasText: "desktop" }).first().waitFor({ timeout: 15_000 });
      if (await wsHeaders.filter({ hasText: "phone" }).count()) {
        throw new Error("the local 'phone' workspace bleeds into the mirrored context — not a strict mirror");
      }
      await closeSessionPanel(page);
      return "remote selected — mirrored session rendered as a plain row";
    }

    // The explicit spawn: the Remote view's host card button must reach
    // /vm/openSession on the authority and land a new row in the model —
    // not a local shell under the host's name.
    case "hostSpawn": {
      const page = await appPage(env);
      // The globe opens the Remote view (management surface); its host
      // card carries the explicit "Open remote session" button.
      const globe = page.locator('button[data-tip^="Remote"]').first();
      await globe.waitFor({ timeout: 30_000 });
      await globe.click();
      const spawn = page.locator("button[data-remote-open]").first();
      await spawn.waitFor({ timeout: 30_000 });
      // Count rows BEFORE the click — the spawn→replica→reload round-trip
      // can beat a post-click baseline and fake "no growth".
      const drawerRowCount = () => page.locator('div[data-tip]').count();
      const before = await drawerRowCount();
      await spawn.click();
      // Back to the mirrored context — the spawned session lands via
      // the replica merge as a new drawer row.
      await openSessionPanel(page);
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        if ((await drawerRowCount()) > before) break;
        await sleep(500);
      }
      if ((await drawerRowCount()) <= before) {
        throw new Error(`'Open remote session' grew no session row in 30s — stuck at ${before}`);
      }
      // Decisive proof the spawn went through the shared model: the
      // authority logged the /vm/openSession invoke. A local spawn under
      // the host's name (the bug this flow guards) never reaches it.
      const log = readFileSync(join(env.AXN_TERM_STATE_DIR, "authority.log"), "utf8");
      if (!log.includes("[authority] openSession")) {
        throw new Error(
          "spawn grew a session row but /vm/openSession never reached the authority — " +
          "the phone spawned locally",
        );
      }
      return `host card spawned via /vm/openSession — ${await drawerRowCount()} session rows`;
    }

    // Viewport claims (docs/remote.md): only the session the viewer has
    // VISIBLE pins the host's geometry — effective size = min over all
    // claimants; a device watching nothing leaves no claim. Assert the
    // whole chain: while remoteType had mirror-shell on screen the host
    // PTY took the phone's (smaller) size; selecting Local detaches the
    // mirror — the claim dies with the streams and the host relaxes to
    // the owner's 200x50.
    case "viewportRelax": {
      const page = await appPage(env);
      const log = () =>
        readFileSync(join(env.AXN_TERM_STATE_DIR, "authority.log"), "utf8");
      const shrank = () =>
        (log().match(/\[authority\] resize \S+ (\d+)x\d+/g) ?? []).some(
          (l) => Number(l.match(/ (\d+)x/)?.[1]) < 200,
        );
      const relaxed = (id) =>
        log().includes(`[authority] resize ${id} 200x50`);
      if (!shrank()) {
        throw new Error(
          "no sub-200 resize logged — the viewer never claimed the watched session's viewport",
        );
      }
      // Selecting Local detaches the mirror backend; the seeded pty's
      // claim dies and applyEffectiveSize relaxes it to the owner size.
      const local = page.locator('button[data-tip="Local"]').first();
      await local.waitFor({ timeout: 15_000 });
      await local.click();
      try {
        await page
          .locator('button[data-tip="Local"][aria-pressed="true"]')
          .waitFor({ timeout: 10_000 });
      } catch {
        throw new Error("tapping Local never selected the local context");
      }
      // Local is a real context — the drawer must show THIS device's own
      // model again ("phone"), not the remote's ("desktop").
      await openSessionPanel(page);
      const wsHeaders = page.locator('div[data-tip*="right-click for options"]');
      await wsHeaders.filter({ hasText: "phone" }).first().waitFor({ timeout: 15_000 });
      if (await wsHeaders.filter({ hasText: "desktop" }).count()) {
        throw new Error("the remote 'desktop' workspace bleeds into the Local context");
      }
      await closeSessionPanel(page);
      const deadline = Date.now() + 15_000;
      while (!relaxed("flow-seeded-shell") && Date.now() < deadline) {
        await sleep(500);
      }
      if (!relaxed("flow-seeded-shell")) {
        throw new Error(
          "leaving the remote never relaxed the host PTY — a stale viewport claim is pinning it",
        );
      }
      return "watching shrank the host PTY; detaching relaxed it to the owner's 200x50";
    }

    // Drive the mirrored session's PTY end to end: tap its row, focus the
    // xterm, type — the marker lands in a file on THIS host machine.
    case "remoteType": {
      const page = await appPage(env);
      await openSessionPanel(page);
      const row = page.locator('div[data-tip="mirror-shell"]').first();
      await row.waitFor({ timeout: 15_000 });
      await row.click();
      // Selecting on the phone layout closes the drawer — wait for that,
      // then the session's terminal has to mount and attach before its
      // xterm (and helper textarea) become visible.
      await page.waitForSelector('[data-sidebar="closed"]', { timeout: 10_000 });
      // The helper textarea is 0×0 in this build — like a real user, tap
      // the terminal to focus, then type.
      const xterm = page.locator(".xterm:visible").first();
      try {
        await xterm.waitFor({ timeout: 30_000 });
      } catch {
        const dbg = await page.evaluate(`JSON.stringify({
          sidebar: document.querySelector('[data-sidebar]')?.getAttribute('data-sidebar'),
          xterms: document.querySelectorAll('.xterm').length,
          overlays: [...document.querySelectorAll('.absolute.inset-0')].map((x) => x.textContent.trim().slice(0, 80)),
          overlayText: document.body.textContent.match(/Cannot reach[^\\n]*|Connecting to[^\\n]*|attaching[^\\n]*/)?.[0],
        })`);
        throw new Error(`no visible xterm after selecting mirror-shell — ${dbg}`);
      }
      const marker = `axn-mirror-ok-${Math.random().toString(36).slice(2, 8)}`;
      const markerPath = join(tmpdir(), `${marker}.txt`);
      await xterm.click();
      await page.keyboard.type(`echo ${marker} > ${markerPath}`, { delay: 15 });
      await page.keyboard.press("Enter");
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        if (existsSync(markerPath) && readFileSync(markerPath, "utf8").includes(marker)) {
          return `mirror roundtrip — keystrokes drove a host shell via the mirrored PTY (${markerPath})`;
        }
        await sleep(500);
      }
      throw new Error(`marker never appeared at ${markerPath} — mirrored PTY write did not land`);
    }

    case "remoteSession": {
      const page = await appPage(env);
      // Rail host card → "New session on <host>" — NOT the local-shell
      // entry, which also matches and would write the marker on-device.
      const btn = page.locator('[data-tip*="New session on"]:not([data-tip="New session on Local"])').first();
      await btn.waitFor({ timeout: 30_000 });
      await btn.click();
      await page.waitForSelector(".xterm-helper-textarea", { timeout: 30_000 });
      // Keystrokes only reach xterm while its hidden helper textarea is
      // focused — clicking the canvas does not focus it inside the
      // WebView. Focus it directly, then type into the remote PTY: the
      // file lands on the HOST, proving input travelled the pinned wss.
      const marker = `axn-mobile-ok-${Math.random().toString(36).slice(2, 8)}`;
      const markerPath = join(tmpdir(), `${marker}.txt`);
      await page.locator(".xterm-helper-textarea").first().focus();
      await page.keyboard.type(`echo ${marker} > ${markerPath}`, { delay: 15 });
      await page.keyboard.press("Enter");
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        if (existsSync(markerPath) && readFileSync(markerPath, "utf8").includes(marker)) {
          return `remote session roundtrip — host wrote ${markerPath}`;
        }
        await sleep(500);
      }
      throw new Error(`marker never appeared at ${markerPath} — remote PTY write did not land`);
    }

    case "close": {
      const serial = deviceSerial(env);
      try { adb("-s", serial, "shell", "am", "force-stop", PKG); } catch { /* fine */ }
      for (const name of ["authority", "host"]) {
        try {
          const pid = readFileSync(join(env.AXN_TERM_STATE_DIR, `${name}.pid`), "utf8").trim();
          process.kill(Number(pid), "SIGTERM");
        } catch { /* already gone */ }
      }
      return "app stopped, authority stopped, host stopped";
    }

    default:
      throw new Error(`Unknown axn-term-mobile action: ${action}`);
  }
}

// Same two-mode contract as axn-term.js: in-process via run(step, env),
// or subprocess per step with AXN_STEP JSON and AXN_TERM_* persistence.
if (process.env.AXN_STEP) {
  (async () => {
    const envFile = join(
      tmpdir(),
      `axn-term-mobile-adapter-${(process.env.AXN_FLOW_DIR ?? process.cwd()).replace(/[^a-zA-Z0-9]/g, "_")}.json`,
    );
    const step = JSON.parse(process.env.AXN_STEP);
    const env = { ...process.env };
    const isPrepare = (step.args?.action ?? "").startsWith("prepare");
    if (!isPrepare && existsSync(envFile)) {
      try { Object.assign(env, JSON.parse(readFileSync(envFile, "utf8"))); } catch { /* corrupt */ }
    }
    try {
      const result = await run(step, env);
      if (result !== undefined && result !== null) {
        console.log(typeof result === "string" ? result : JSON.stringify(result));
      }
    } finally {
      const persisted = {};
      for (const [key, value] of Object.entries(env)) {
        if (key.startsWith("AXN_TERM_")) persisted[key] = value;
      }
      writeFileSync(envFile, JSON.stringify(persisted, null, 2), { mode: 0o600 });
      chmodSync(envFile, 0o600);
    }
    // Playwright's adb/CDP sockets outlive the action — without an explicit
    // exit the subprocess hangs and the runner waits forever.
    process.exit(0);
  })().catch((err) => {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exit(1);
  });
}
