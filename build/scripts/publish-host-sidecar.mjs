#!/usr/bin/env node
/**
 * Publish the "Share this device" host sidecar (apps/host, AxnTerm.Host)
 * self-contained single-file into src-tauri/binaries/ under the externalBin
 * naming convention (`<name>-<rust-triple>`) so `pnpm tauri build` installs
 * it next to the app executable where host.rs resolves it — in the
 * .deb/.rpm that is /usr/bin/axn-term-host.
 *
 *   node build/scripts/publish-host-sidecar.mjs [--required]
 *
 * Requires dotnet + a platform this script maps to a RID. Without them it
 * warns and exits 0 (dev convenience — callers clear externalBin via `-c`
 * and the bundle ships without the sidecar); `--required` makes a missing
 * publish fatal (CI/release — silently shipping no sidecar means pairing
 * is broken in the shipped build).
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const required = process.argv.includes("--required");
const platform = process.platform;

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

function run(cmd, args) {
  const r = spawnSync(cmd, args, { stdio: "inherit", shell: platform === "win32" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (${r.status})`);
}

export function publishHostSidecar() {
  const rid = DOTNET_RID;
  const dotnet = spawnSync("dotnet", ["--version"], {
    shell: platform === "win32",
    stdio: "ignore",
  });
  if (dotnet.status !== 0 || !rid || !RUST_TRIPLE) {
    console.warn("publish-host-sidecar: dotnet/RID unavailable — skipping axn-term-host sidecar");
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
    console.warn(`publish-host-sidecar: publish produced no ${published} — skipping sidecar`);
    return false;
  }
  const exe = platform === "win32" ? ".exe" : "";
  const dest = join("apps/desktop/src-tauri/binaries", `axn-term-host-${RUST_TRIPLE}${exe}`);
  mkdirSync(join(dest, ".."), { recursive: true });
  copyFileSync(published, dest);
  chmodSync(dest, 0o755);
  console.log(`publish-host-sidecar: ready for externalBin → ${dest}`);
  return true;
}

// Standalone entry — `import` only when another script pulls the function.
// Compare native paths: on win32 argv[1] uses backslashes and a
// `file://${argv[1]}` template can never match import.meta.url.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const ok = publishHostSidecar();
  if (!ok && required) {
    console.error("publish-host-sidecar: --required given — failing the build");
    process.exit(1);
  }
}
