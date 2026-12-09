#!/usr/bin/env node
// `pnpm build:desktop` / `pnpm build:hmr` — host-build wrappers that chain the
// structural scripts: `pnpm tauri build` (bundle targets come from
// tauri.conf.json, so the host OS decides what gets produced — macOS: .app,
// Linux: deb + rpm + AppImage, Windows: NSIS + MSI) plus `pnpm dmg` on macOS
// (make-dmg.sh replaces tauri-bundler's flaky dmg step — "dmg" is deliberately
// absent from the bundle targets).
//
// `hmr` builds the axn-term-hmr dev variant against tauri.term-hmr.conf.json.
// The docker desktop builder runs this same wrapper (build-desktop.sh).
import { spawnSync } from "node:child_process";
import { existsSync, copyFileSync, chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const platform = process.platform;
const hmr = process.argv[2] === "hmr";

const run = (cmd, args) => {
  const r = spawnSync(cmd, args, { stdio: "inherit", shell: platform === "win32" });
  if (r.error) {
    console.error(`build-desktop: failed to run ${cmd}:`, r.error.message);
    process.exit(1);
  }
  if (r.status !== 0) process.exit(r.status ?? 1);
};

// The "Share this device" host sidecar (apps/host, AxnTerm.Host): published
// self-contained single-file, then placed in src-tauri/binaries/ under the
// externalBin naming convention (`<name>-<rust-triple>`) so `pnpm tauri
// build` installs it next to the app executable where host.rs resolves it —
// in the .deb/.rpm that is /usr/bin/axn-term-host. Requires dotnet — without
// it the step warns, externalBin is cleared via `-c`, and the bundle ships
// without the sidecar (the rail then says how to provide one).
const DOTNET_RID = {
  darwin: { arm64: "osx-arm64", x64: "osx-x64" },
  linux: { arm64: "linux-arm64", x64: "linux-x64" },
  win32: { arm64: "win-arm64", x64: "win-x64" },
}[platform]?.[process.arch];

const RUST_TRIPLE = {
  darwin: { arm64: "aarch64-apple-darwin", x64: "x86_64-apple-darwin" },
  linux: { arm64: "aarch64-unknown-linux-gnu", x64: "x86_64-unknown-linux-gnu" },
  win32: { arm64: "aarch64-pc-windows-msvc", x64: "x86_64-pc-windows-msvc" },
}[platform]?.[process.arch];

const hostSidecar = () => {
  const rid = DOTNET_RID;
  const dotnet = spawnSync("dotnet", ["--version"], {
    shell: platform === "win32",
    stdio: "ignore",
  });
  if (dotnet.status !== 0 || !rid || !RUST_TRIPLE) {
    console.warn("build-desktop: dotnet/RID unavailable — skipping axn-term-host sidecar");
    return false;
  }
  const out = "target/host-publish";
  run("dotnet", [
    "publish",
    "apps/host/AxnTerm.Host.csproj",
    "-c",
    "Release",
    "-f",
    "net10.0",
    "-r",
    rid,
    "--self-contained",
    "true",
    "-p:PublishSingleFile=true",
    // Native deps (libporta_pty) embed + self-extract at runtime — the
    // shipped artifact must be one file; externalBin only carries it.
    "-p:IncludeNativeLibrariesForSelfExtract=true",
    "-p:UseAppHost=true",
    "-o",
    out,
  ]);
  const published = join(out, platform === "win32" ? "AxnTerm.Host.exe" : "AxnTerm.Host");
  if (!existsSync(published)) {
    console.warn(`build-desktop: publish produced no ${published} — skipping sidecar`);
    return false;
  }
  const exe = platform === "win32" ? ".exe" : "";
  const dest = join("apps/desktop/src-tauri/binaries", `axn-term-host-${RUST_TRIPLE}${exe}`);
  mkdirSync(join(dest, ".."), { recursive: true });
  copyFileSync(published, dest);
  chmodSync(dest, 0o755);
  console.log(`build-desktop: host sidecar ready for externalBin → ${dest}`);
  return true;
};

const build = ["tauri", "build"];
const dmg = ["dmg"];
if (hmr) {
  build.push("-c", "src-tauri/tauri.term-hmr.conf.json");
  dmg.push("axn-term-hmr", "apps/desktop/src-tauri/tauri.term-hmr.conf.json");
}
if (!hostSidecar()) {
  // No sidecar published → clear externalBin so the bundle still ships.
  build.push("-c", JSON.stringify({ bundle: { externalBin: [] } }));
}

run("pnpm", build);
if (platform === "darwin") run("pnpm", dmg);
