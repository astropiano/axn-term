#!/usr/bin/env node
// Copies the installers of one release build out of target/release/bundle/
// into an output directory under uniform names:
//
//   axn-term_<version>_<os>_<arch>.<ext>
//
//   node build/scripts/collect-release-assets.mjs <version> <os> <arch> <outdir>
//
// <os> is macos | linux | windows. The macOS .app is shipped as .app.tar.gz
// (tar keeps the bundle's symlinks and code signature intact). Fails if a
// platform produced none of its expected installers.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const [version, os, arch, outArg] = process.argv.slice(2);
if (!version || !os || !arch || !outArg) {
  console.error("usage: collect-release-assets.mjs <version> <os> <arch> <outdir>");
  process.exit(2);
}

const bundle = resolve("target/release/bundle");
const out = resolve(outArg);
mkdirSync(out, { recursive: true });
const base = `axn-term_${version}_${os}_${arch}`;

// [bundle subdir, file suffix, published extension, required]
const KINDS = {
  macos: [["dmg", ".dmg", "dmg", true]],
  linux: [
    ["deb", ".deb", "deb", true],
    ["rpm", ".rpm", "rpm", true],
    ["appimage", ".AppImage", "AppImage", true],
  ],
  windows: [
    ["nsis", "-setup.exe", "setup.exe", true],
    ["msi", ".msi", "msi", false], // skipped for non-numeric prereleases
  ],
}[os];
if (!KINDS) {
  console.error(`collect-release-assets: unknown os "${os}"`);
  process.exit(2);
}

const collected = [];
for (const [dir, suffix, ext, required] of KINDS) {
  const src = join(bundle, dir);
  const files = existsSync(src)
    ? readdirSync(src).filter((f) => f.endsWith(suffix) && f.startsWith("axn-term"))
    : [];
  if (files.length !== 1) {
    if (!required && files.length === 0) continue;
    console.error(
      `collect-release-assets: expected one ${suffix} in ${src}, found ${files.length}: ${files.join(", ")}`,
    );
    process.exit(1);
  }
  const dest = join(out, `${base}.${ext}`);
  copyFileSync(join(src, files[0]), dest);
  collected.push(dest);
}

if (os === "macos") {
  const app = join(bundle, "macos", "axn-term.app");
  if (!existsSync(app)) {
    console.error(`collect-release-assets: ${app} not found`);
    process.exit(1);
  }
  const dest = join(out, `${base}.app.tar.gz`);
  const r = spawnSync("tar", ["-czf", dest, "-C", join(bundle, "macos"), "axn-term.app"], {
    stdio: "inherit",
  });
  if (r.status !== 0) process.exit(r.status ?? 1);
  collected.push(dest);
}

for (const f of collected) console.log(f);
