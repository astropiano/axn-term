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
async function appPage(env, timeoutMs = 30_000) {
  process.env.ANDROID_HOME ??= androidHome();
  process.env.ANDROID_SDK_ROOT ??= androidHome();
  const { _android } = await import("playwright-core");
  const [device] = await _android.devices();
  if (!device) throw new Error("Playwright sees no adb device");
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

function hostLog(env) {
  const f = join(env.AXN_TERM_STATE_DIR, "host.log");
  try {
    const lines = readFileSync(f, "utf8").split("\n").filter(Boolean);
    return `last ${Math.min(lines.length, 8)} lines of ${f}:\n${lines.slice(-8).join("\n")}`;
  } catch {
    return `no host log at ${f}`;
  }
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
        adb("-s", serial, "install", "-r", apk);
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
      env.AXN_TERM_PAIR_LINK = issued.link;
      return `pair link issued (fingerprint ${issued.fingerprint})`;
    }

    case "appLaunch": {
      const serial = deviceSerial(env);
      adb("-s", serial, "shell", "am", "force-stop", PKG);
      adb("-s", serial, "shell", "monkey", "-p", PKG, "-c", "android.intent.category.LAUNCHER", "1");
      const page = await appPage(env);
      await page.waitForSelector("input[type=url]", { timeout: 30_000 });
      return `app launched — ConnectScreen showing`;
    }

    case "pairViaLink": {
      const link = env.AXN_TERM_PAIR_LINK;
      if (!link) throw new Error("AXN_TERM_PAIR_LINK not set — run hostPairIssue first");
      const page = await appPage(env);
      await page.fill("input[type=url]", link);
      await page.click("button[type=submit]");
      // onPaired → resolve() → startViewer: the connect form unmounts.
      await page.waitForSelector("input[type=url]", { state: "detached", timeout: 30_000 });
      // The roster seed must carry the TLS pin — proof the pinned plugin
      // path redeemed (not a WebView fetch fallback).
      const dev = await page.evaluate(() => {
        const s = JSON.parse(localStorage.getItem("axn-term:settings") ?? "{}");
        return s.remoteDevice ?? null;
      });
      if (!dev?.hostId) throw new Error("paired but remoteDevice missing from settings");
      if (!dev.spki) throw new Error(`paired but no SPKI pin stored: ${JSON.stringify(dev)}`);
      env.AXN_TERM_MOBILE_HOST_ID = dev.hostId;
      return `paired to ${dev.url} as ${dev.deviceId} (pin stored)`;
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
      try {
        const pid = readFileSync(join(env.AXN_TERM_STATE_DIR, "host.pid"), "utf8").trim();
        process.kill(Number(pid), "SIGTERM");
      } catch { /* already gone */ }
      return "app stopped, host stopped";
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
