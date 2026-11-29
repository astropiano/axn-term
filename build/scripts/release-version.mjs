#!/usr/bin/env node
// Release version check: tauri.conf.json is the single source of truth for the
// app version; every other manifest must agree with it, and it must be SemVer.
//
//   node build/scripts/release-version.mjs          # prints the version
//   node build/scripts/release-version.mjs --github # also writes GITHUB_OUTPUT
//
// Outputs (with --github): version, tag (v<version>), prerelease (true/false),
// msi (true when the version is MSI-compatible — WiX only accepts numeric
// prerelease identifiers, so e.g. 1.2.0-beta.1 ships NSIS only).
import { readFileSync, appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (p) => readFileSync(join(root, p), "utf8");
const json = (p) => JSON.parse(read(p)).version;

const SOURCE = "apps/desktop/src-tauri/tauri.conf.json";
const version = json(SOURCE);

// semver.org's official regex.
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const fail = (msg) => {
  console.error(`release-version: ${msg}`);
  process.exit(1);
};

if (typeof version !== "string" || !SEMVER.test(version)) {
  fail(`${SOURCE} version "${version}" is not valid SemVer`);
}

const cargo = read("apps/desktop/src-tauri/Cargo.toml").match(
  /^\[package\][\s\S]*?^version\s*=\s*"([^"]+)"/m,
)?.[1];

const others = {
  "package.json": json("package.json"),
  "apps/desktop/package.json": json("apps/desktop/package.json"),
  "apps/desktop/src-tauri/Cargo.toml": cargo,
};
const mismatched = Object.entries(others).filter(([, v]) => v !== version);
if (mismatched.length) {
  fail(
    `version mismatch — ${SOURCE} says ${version}, but ` +
      mismatched.map(([f, v]) => `${f} says ${v ?? "<missing>"}`).join(", "),
  );
}

const pre = SEMVER.exec(version)[4];
const prerelease = pre !== undefined;
const msi = !prerelease || /^\d+$/.test(pre);

console.log(version);
if (process.argv.includes("--github")) {
  const out = process.env.GITHUB_OUTPUT;
  if (!out) fail("--github needs GITHUB_OUTPUT");
  appendFileSync(
    out,
    `version=${version}\ntag=v${version}\nprerelease=${prerelease}\nmsi=${msi}\n`,
  );
}
