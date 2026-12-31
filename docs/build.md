# Building axn-term

How the desktop app is packaged — host builds, the Docker builders, and
where artifacts land.

## Layers

- **Structural scripts** — `pnpm tauri build` (the `tauri` script is
  `pnpm --filter @axn-term/desktop tauri`) and `pnpm dmg`
  (`build/scripts/make-dmg.sh`). Bundle targets live in
  `apps/desktop/src-tauri/tauri.conf.json` as
  `bundle.targets: ["app", "deb", "rpm", "appimage", "nsis", "msi"]` —
  the bundler skips targets invalid for the host OS, so the same command
  produces the right set everywhere. `dmg` is deliberately absent (see
  below).
- **Wrappers** — `pnpm build:desktop` and `pnpm build:hmr` run
  `build/scripts/build-desktop.mjs`, which invokes `pnpm tauri build` and,
  on macOS only, `pnpm dmg`. npm scripts run under `cmd` on Windows, so a
  per-OS conditional can't live in package.json — hence the tiny Node
  wrapper (Node is guaranteed by pnpm).
- **Docker builders** — `pnpm build:desktop:docker` /
  `pnpm build:desktop:windows` (`build/build-desktop*.sh` →
  `docker-compose.build.yml`). The Linux builder runs the *same*
  `pnpm build:desktop` wrapper inside the container; the Windows builder is
  a cargo-xwin + NSIS cross-compile, not a host build, so it keeps its own
  flags.

## Host build

Prerequisites: Node.js 22+, pnpm 10.5.2 (the `packageManager` pin), Rust
via rustup, and the Tauri system dependencies
(<https://tauri.app/start/prerequisites/>). On Windows that's Visual
Studio 2022 Build Tools with the `VCTools` workload plus the WebView2
runtime (preinstalled on Windows 10/11); `winget install
Microsoft.VisualStudio.2022.BuildTools` and `Rustlang.Rustup` cover both
toolchains.

```bash
pnpm install --frozen-lockfile
pnpm build:desktop
```

`build-desktop.mjs` also publishes the "Share this device" host sidecar
(`apps/host` → `src-tauri/binaries/axn-term-host-<triple>`), which needs
the .NET 10 SDK. Without dotnet it warns
(`publish-host-sidecar: ... skipping`) and ships the bundle without the
sidecar by clearing `externalBin` — written to a generated
`apps/desktop/tauri.no-sidecar.conf.json` and passed via `-c` because an
inline JSON override loses its quotes when `pnpm` is spawned through
`cmd` on Windows.

Artifacts land in `target/release/bundle/`:

| Host    | Artifacts                                                            |
| ------- | -------------------------------------------------------------------- |
| macOS   | `macos/axn-term.app` + `dmg/axn-term_<ver>_<arch>.dmg`               |
| Linux   | `deb/*.deb`, `rpm/*.rpm`, `appimage/*.AppImage`                        |
| Windows | `nsis/*.exe`, `msi/*.msi`                                              |

The bare binary is always at `target/release/axn-term`.

On macOS the repo's signing identity (`bundle.macOS.signingIdentity`) only
exists on the dev machines — sign adhoc elsewhere, noting that adhoc builds
may re-ask for Local Network access (see
[docs/macos-packaging.md](macos-packaging.md)):

```bash
APPLE_SIGNING_IDENTITY="-" pnpm build:desktop
```

### Dev variant: axn-term-hmr

```bash
pnpm build:hmr
```

Same wrapper with the `hmr` argument — builds against
`src-tauri/tauri.term-hmr.conf.json` (product/binary `axn-term-hmr`, yellow
icon set). On macOS it also produces `axn-term-hmr.dmg`; on Linux the
variant's deb/rpm/AppImage. Details: [docs/development.md](development.md).

### The DMG step (`pnpm dmg`)

`pnpm dmg` runs `build/scripts/make-dmg.sh`: a single
`hdiutil create -srcfolder <staging> -format UDZO` that writes the
compressed image directly — no read-write image, no Finder-arranging
AppleScript. It replaces tauri-bundler's create-dmg fork, whose
mount/detach round-trip regularly fails with "resource busy" and leaves
stale `rw.*` volumes mounted — which is why `dmg` is excluded from
`bundle.targets` and chained as a separate step (automatically, by
`build:desktop`, on macOS).

Arguments: `pnpm dmg [app-name] [tauri-conf]` — the wrapper passes
`axn-term-hmr apps/desktop/src-tauri/tauri.term-hmr.conf.json` for the hmr
variant. The script is a no-op off macOS but is only invoked on darwin
anyway (it needs bash).

## Docker builds

No host toolchain required beyond Docker:

```bash
pnpm build:desktop:docker     # Linux artifacts → ./artifacts/desktop/
pnpm build:desktop:windows    # Windows NSIS installer → ./artifacts/windows/
./build/build-all.sh          # desktop artifacts + server images
```

`docker-compose.build.yml` defines `desktop-build` (node:22-bookworm + Rust
+ Tauri Linux deps; cargo/pnpm/vite caches in named volumes; the repo is
mounted read-only at `/src` and rsynced to a writable `/build` copy;
artifacts are staged to `/output` → `./artifacts/`) and
`desktop-windows-build` (cargo-xwin + NSIS, cross-compiles
`x86_64-pc-windows-msvc`).

The desktop builder's entry point `build/scripts/build-desktop.sh`:
rsync → `pnpm install --frozen-lockfile` → **`pnpm build:desktop`** (the
same wrapper as host builds — `targets` from tauri.conf.json produces
deb + rpm + AppImage) → stage artifacts → `package-arch.sh` (an Arch
Linux package on top) → chown outputs to the host user. `NO_STRIP=1` is
exported because linuxdeploy's bundled strip is too old for RELR
(`.relr.dyn`) sections modern toolchains emit and would abort the whole
AppImage step.

Notes on bundler toolchains:

- RPM bundling is pure-Rust (`rpm-rs`) — no `rpmbuild` needed anywhere.
- The `.deb` bundler uses `dpkg-deb` (present on Debian/Ubuntu and in the
  builder image); AppImage needs `libfuse2` + `zstd` (in the image).
- Release builds can stamp a version into the build copy via
  `APP_VERSION` → `build/scripts/set-version.sh` (docker path only).

## Internals worth knowing

- `src-tauri/build.rs` stamps `AXN_BUILD_DATE` (UTC, re-run when `../dist`
  or `src` change); `lib.rs` shows it in the macOS "About axn-term" item.
- Native menu bar (`app_menu` in `lib.rs`): macOS keeps Tauri's default
  menus + a View submenu. Linux/Windows get a small custom menu — &File
  (Preferences…, Quit), &View (Zoom In/Out/Actual Size → `uiZoom`, Reload),
  &Help (About). `Menu::default` is avoided there because only its About
  works and its Edit accelerators (Ctrl+C/X/V/…) would be swallowed before
  the PTY sees them; Quit is a custom `axn-quit` item (the predefined one
  binds Ctrl+Q, needed for XON). The bar starts hidden per window; the
  frontend toggles it on a solo Alt tap (Alt-as-modifier doesn't toggle),
  accelerators stay live while hidden.
- Icons: `src-tauri/icons/icon.icns` is **not** `tauri icon` output — it's
  built from `icons/icon-macos.svg`, a plated variant (axn-dark `#141110`
  squircle, Apple 824/1024 grid) by `build/scripts/make-macos-icon.sh`
  (rsvg-convert + iconutil); a transparent interior composites poorly over
  the macOS Dock. Re-run the script after regenerating PNGs with
  `tauri icon`. The hmr variant has its own yellow set in
  `src-tauri/icons-hmr/` (`make-macos-icon.sh hmr`).
- Manual Arch repackage of a host `deb` build: `ar x` the `.deb` +
  `bsdtar -xf data.tar.gz -C "$pkgdir"` via a `PKGBUILD`; the docker
  builder automates this with `package-arch.sh`.
- Remote-backend e2e (needs a local session host,
  `SESSION_HOST_PORT=7682 dotnet run --project apps/session-host`):
  `node tests/ramphastos-e2e.mjs` and
  `node --experimental-strip-types tests/remote-backend-e2e.mjs`.

## Related docs

- [docs/releasing.md](releasing.md) — CI release flow: push to `release`
  → GitHub Release with installers for every platform.
- [docs/macos-packaging.md](macos-packaging.md) — code-signing identity and
  the Local Network permission trap.
- [docs/development.md](development.md) — `axn-term-hmr`, axn-dev flows,
  storybook.
- `AGENTS.md` — project conventions (points back here for builds).
