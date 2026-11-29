#!/usr/bin/env node
// Sets the app version in every manifest the release checks
// (release-version.mjs), then refreshes Cargo.lock's axn-term entry.
//
//   pnpm release:bump 0.2.0
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const next = process.argv[2]?.replace(/^v/, "");
if (!next) {
  console.error("usage: pnpm release:bump <version>");
  process.exit(2);
}

const edit = (p, fn) => {
  const f = join(root, p);
  const before = readFileSync(f, "utf8");
  const after = fn(before);
  if (after === before) {
    console.error(`bump-version: no version found in ${p}`);
    process.exit(1);
  }
  writeFileSync(f, after);
};
const jsonVersion = (s) => s.replace(/("version"\s*:\s*")[^"]*(")/, `$1${next}$2`);

edit("apps/desktop/src-tauri/tauri.conf.json", jsonVersion);
edit("package.json", jsonVersion);
edit("apps/desktop/package.json", jsonVersion);
edit("apps/desktop/src-tauri/Cargo.toml", (s) =>
  s.replace(/(^\[package\][\s\S]*?^version\s*=\s*")[^"]*(")/m, `$1${next}$2`),
);

// Validates SemVer + agreement; exits non-zero otherwise.
const check = spawnSync(process.execPath, [join(root, "build/scripts/release-version.mjs")], {
  stdio: "inherit",
});
if (check.status !== 0) process.exit(check.status ?? 1);

// Keep Cargo.lock in step so `cargo test --locked` stays green.
const lock = spawnSync("cargo", ["update", "-p", "axn-term", "--offline"], {
  cwd: root,
  stdio: "inherit",
});
if (lock.status !== 0) {
  console.warn("bump-version: could not refresh Cargo.lock — run `cargo update -p axn-term`.");
}
