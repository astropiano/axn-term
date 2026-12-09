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
import { existsSync, copyFileSync, chmodSync } from "node:fs";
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
// self-contained single-file, then placed next to the app executable where
// host.rs resolves it. Requires dotnet — without it the step warns and the
// bundle ships without the sidecar (the rail then says how to provide one).
const DOTNET_RID = {
  darwin: { arm64: "osx-arm64", x64: "osx-x64" },
  linux: { arm64: "linux-arm64", x64: "linux-x64" },
  win32: { arm64: "win-arm64", x64: "win-x64" },
}[platform]?.[process.arch];

const hostSidecar = () => {
  const rid = DOTNET_RID;
  const dotnet = spawnSync("dotnet", ["--version"], {
    shell: platform === "win32",
    stdio: "ignore",
  });
  if (dotnet.status !== 0 || !rid) {
    console.warn("build-desktop: dotnet/RID unavailable — skipping axn-term-host sidecar");
    return;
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
    "-p:UseAppHost=true",
    "-o",
    out,
  ]);
  const published = join(out, platform === "win32" ? "AxnTerm.Host.exe" : "AxnTerm.Host");
  const name = platform === "win32" ? "axn-term-host.exe" : "axn-term-host";
  // The Rust sidecar lookup is `current_exe().with_file_name(name)` — on
  // macOS that's <app>/Contents/MacOS/. The sidecar then re-signs: the new
  // file itself first, then the bundle, with the same ad-hoc identity the
  // bundler used.
  if (platform === "darwin") {
    const app = `target/release/bundle/macos/${hmr ? "axn-term-hmr" : "axn-term"}.app`;
    const dest = join(app, "Contents/MacOS", name);
    if (!existsSync(app)) {
      console.warn(`build-desktop: ${app} not found — skipping sidecar install`);
      return;
    }
    copyFileSync(published, dest);
    chmodSync(dest, 0o755);
    run("codesign", ["--force", "--sign", "axn-term Code Signing", dest]);
    run("codesign", ["--force", "--sign", "axn-term Code Signing", app]);
    console.log(`build-desktop: installed host sidecar → ${dest}`);
  } else {
    console.warn(`build-desktop: host sidecar bundling is wired for macOS only — binary at ${published}`);
  }
};

const build = ["tauri", "build"];
const dmg = ["dmg"];
if (hmr) {
  build.push("-c", "src-tauri/tauri.term-hmr.conf.json");
  dmg.push("axn-term-hmr", "apps/desktop/src-tauri/tauri.term-hmr.conf.json");
}

run("pnpm", build);
hostSidecar();
if (platform === "darwin") run("pnpm", dmg);
