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

const build = ["tauri", "build"];
const dmg = ["dmg"];
if (hmr) {
  build.push("-c", "src-tauri/tauri.term-hmr.conf.json");
  dmg.push("axn-term-hmr", "apps/desktop/src-tauri/tauri.term-hmr.conf.json");
}

run("pnpm", build);
if (platform === "darwin") run("pnpm", dmg);
