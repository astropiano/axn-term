# Project conventions for axn-term

One shared web shell frontend over pluggable session backends: the desktop
app embeds it in Tauri with an in-process Rust PTY stack; the browser app
runs the same UI against remote session hosts through a WebSocket gateway.

## Repository vs. application name

- Repository / directory name: `axn-term`
- Shipped application name: `axn-term`
- macOS bundle identifier: `dev.axn-term.axn-term`
- Dev variant (HMR frontend, yellow icon, `~/.axn-term-hmr`):
  `axn-term-hmr` / `dev.axn-term.axn-term-hmr`

## Layout

- `apps/desktop` — Tauri desktop app (`src-tauri` is the only Cargo
  workspace member); binds the shared UI to `tauriBackend`/`tauriServices`.
- `apps/web` — browser app; same UI bound to `WsBackend` (gateway `/ws`) +
  `browserServices`, `RemoteBackend` when `VITE_RAMPHASTOS_URL` is set.
- `apps/gateway`, `apps/session-host` — .NET services (`axn-term.slnx`).
- `libs/` — `shell-ui` (protocol-agnostic UI), `session-backend` (the port
  + adapters), `plugin-sdk`, `ui` (theme CSS).
- `plugins/` — example external plugins; `flows/` — `axn-dev` end-to-end
  flow tests; `scenarios/` — `axn-dev` compose scenarios; `tests/` — Rust
  and node e2e harnesses.

## Rules that apply everywhere

- **The seam.** UI components never import platform APIs directly —
  everything platform-specific goes through `SessionBackend` /
  `ShellServices` / `platform.*`. A missing capability is an *absent
  optional method*, never a stubbed no-op.
- **Tooltips** use `data-tip="..."` — never the native `title` attribute.
- **Chrome tokens.** Style UI from the tokens in
  `libs/shell-ui/src/styles.css` (`--chrome`/`--bg`/`--raised`/`--elevated`,
  `--hairline`, `--fill-*`, `--ring`, `--radius-*`, `--dur-*`); reuse
  `app/chromeStyles.ts`, `RailItem`, `PanelHeader`, `EmptyState`,
  `tabStripTabClasses` instead of ad-hoc classes. Sentence case, no
  `uppercase`; 11 px minimum text. `--font-ui` for chrome, `--font-mono`
  only for terminal/editor/code.
- **Motion** goes through `libs/shell-ui/src/motion` (`surfaceRef`,
  `useSurface`, `MotionList`, `Fold`, `MotionPage`), never `gsap` directly;
  hover and colour changes stay CSS transitions. Terminals, typing,
  scrolling and session switching are instant. See
  [docs/shell-ui.md](docs/shell-ui.md#motion).
- **All PTY writes** — keys, hidden commands, Shift+Enter — go through the
  ordered `createTerminalInput` writer (`terminalRenderer.ts`), never
  directly.
- **Terminal unmount cleanups** wrap each teardown step in `safely()` and
  dispose the renderer addon before the xterm.
- **Errors** are contained by `ErrorBoundary` — one per session sub-view
  tab, one root in `ShellApp`.
- **Persisted state**: structural changes save eagerly (`saveNow`);
  runtime churn stays on the ~2 s dirty flush; session output is saved
  apart, in `scrollback/`, never with an ordinary save. See
  [docs/state-and-config.md](docs/state-and-config.md).
- **Hidden commands**: new `axn-*` built-ins go in `BUILTIN_COMMANDS`
  (`app/builtinCommands.ts`); plugins declare `commands` — see
  [docs/session-internals.md](docs/session-internals.md).

## Build and test

```bash
pnpm install --frozen-lockfile
pnpm dev:desktop          # Tauri dev: vite dev server + cargo run
pnpm build:desktop        # release build → target/release/bundle/
pnpm build:hmr            # axn-term-hmr dev variant
npx nx run-many -t test   # unit tests
pnpm exec tsc --noEmit    # typecheck (from apps/desktop)
pnpm lint                 # oxlint (.oxlintrc.json); errors fail CI, warnings do not
```

Verify with the flow tests that cover the area you changed —
`axn-dev flow -f flows/<file>.xml --adapter axn-term=flows/adapters/axn-term.js`.
See [docs/development.md](docs/development.md) for the flow reference,
`axn-term-hmr`, local ramphastos checkouts, and packaging.

## Internationalization

UI strings use Lingui 6 macros. In components:
`import { Trans, useLingui } from '@lingui/react/macro'`, wrap JSX in
`<Trans>…</Trans>` and attribute strings in `` t`…` ``; module-level tables
use `msg` + `t(descriptor)` at render (a `t` received as a parameter is NOT
a macro binding and is silently skipped). After changing wrapped strings:
`pnpm i18n:extract` → translate new `msgstr` → `pnpm i18n:compile`.
`i18n.test.ts` fails on missing/empty translations and runs
`lingui check sync`. Catalogs: `libs/shell-ui/src/locales/{en,ko}/`.

## Merge request workflow

Do not push directly to `develop` or `main`. Always create a feature
branch, push the branch, open a merge request, and stop for the user to
review. Do not auto-merge; wait for the user to merge after review.

## Where the details live

- [docs/architecture.md](docs/architecture.md) — component map, Rust host
  layout, the online path, testing surface.
- [docs/development.md](docs/development.md) — dev loop, axn-dev, flow
  tests, `axn-term-hmr`, `RAMPHASTOS_LOCAL_DEPS`.
- [docs/build.md](docs/build.md) — packaging: host builds, Docker
  builders, DMG, icons, menu bar.
- [docs/session-internals.md](docs/session-internals.md) — `axn-*`
  commands, dispatch, control socket/CLI, sub-shells, PTY lifetime,
  cross-window session moves, shutdown semantics.
- [docs/plugins.md](docs/plugins.md) — `SessionViewPlugin` API, session
  card, hook bridging, every built-in plugin, file previews, sandboxed
  plugins.
- [docs/shell-ui.md](docs/shell-ui.md) — shared components, chrome tokens,
  rail/shortcuts/panel, terminal input (OSC), links, drag & drop.
- [docs/state-and-config.md](docs/state-and-config.md) — `~/.axn-term/`
  files, config/plugins watch, remote publishing.
- [docs/remote.md](docs/remote.md) — the remote feature's UX contract
  (rail = remote context switcher, never spawns) and its architecture.
- [docs/session-hosts.md](docs/session-hosts.md) — gateway env vars, host
  secrets, per-user environment, `/ws` protocol.
- [docs/agents.md](docs/agents.md) — agent-facing docs (what programs
  inside axn-term see; copy into other repos' agent docs).
- [docs/dev-workflow.md](docs/dev-workflow.md) — the dev-workflow plugin.
- [docs/macos-packaging.md](docs/macos-packaging.md) — code signing &
  Local Network permission.
