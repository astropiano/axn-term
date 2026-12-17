# Architecture Dashboard Plugin

## Goal

Give a running axn-term session a dedicated view of the architecture of its
current repository. The dashboard combines facts read off the code with
repository-authored descriptions and diagrams, and an agent skill tells agents
how to write and maintain the authored part.

## Decisions (review of 2026-11-27)

- **One home for authored content, `.axn-dev/`.** `axn-dev c4model init`
  already writes `.axn-dev/c4model/<slug>/`; the dashboard reads those
  directories instead of a second `diagrams/` folder. Components live in
  `.axn-dev/architecture/architecture.yaml`.
- **Curated vs inferred is a first-class split.** The model keeps them in
  separate fields, the UI badges every section. Curated files are re-read on
  every open (they change without a commit); the inferred scan is cached per
  repo root + commit.
- **Skills ship with the app, not per plugin.** Plugins cannot carry skills;
  `axn-term install` copies the ones embedded from
  `apps/desktop/src-tauri/skills/`. The dashboard's skill is
  `axn-term-architecture`.
- **The code graph comes from ripwire, optionally.** axn-dev has no
  code-graph command (`axn-dev --help`: only `c4model` and `know`).
  `ripwire --deps` (file dependency graph, cycles), `--communities` /
  `--zoom` (modules and bridges) and `--report` cover it. ripwire is a
  separate tool: its section hides when the binary is absent.
- **Opt-in plugin** (`architecture.enabled: true`): the inferred half needs
  axn-dev, which most installs lack.
- **A session tab, not a rail tool** (2026-11-30). The architecture belongs
  to a session's repository, so it opens from the session context menu as a
  tab — via a new generic plugin tab (`kind: 'plugin'`, `renderTab`), so
  other plugins can do the same. No rail item, no full-area view.
- **axn-dev runs on request only.** Opening the tab reads the curated files;
  the scan runs from "Scan repository"/"Rescan", C4 `init`/`render` from
  their buttons.
- **Agents prepare the curated half, one click away.** "Prepare with agent"
  and "Decompose with agent" open a sub-shell tab running the configured CLI
  (`architecture.agent`, default claude) with a seed prompt that names the
  skill. The inferred half needs no agent.

## Model

`libs/shell-ui/src/app/session-plugins/architectureModel.ts` — pure, tested
in `architectureModel.test.ts`.

```yaml
# .axn-dev/architecture/architecture.yaml
system: { name: …, description: … }
components:
  - id: shell-ui              # required, unique
    name: Shell UI            # defaults to id
    kind: library             # free text
    description: …
    paths: [libs/shell-ui]    # repo-relative; missing ones are flagged
    depends-on: [session-backend]   # must name defined ids
```

- `parseScan` — `axn-dev c4model scan` JSON, tolerant of surrounding log lines.
- `parseCurated` — validates; invalid entries are dropped with an issue, only
  broken YAML throws.
- C4 workdirs — `meta.yaml` title/date, `levels/*.md` with written/stub and
  has-diagram flags, the rendered `c4-decomposition.md` when present.
- `loadArchitecture(io, repo, force)` over a four-method IO seam
  (`exec`/`readFile`/`listDir`/`statPath` — the `PluginApi` slice), each part
  failing on its own.

## Stages

1. **Done** — rebase, view on the shared chrome (`PanelHeader`, `EmptyState`,
   `chromeStyles`, `data-tip`), Lingui strings in all locales.
2. **Done** — curated components (select, depends-on / used-by navigation,
   paths open as hosted tabs, missing paths struck through) and C4 workdirs
   (levels open as preview tabs, Mermaid renders there); copyable agent
   prompt when the curated file is absent.
3. **Done** — inferred scan cached per root + commit, shared across sessions,
   manual rescan.
4. **Done** — `axn-term-architecture` skill embedded in `cli.rs`.
4b. **Done** — moved to a session tab (generic plugin tabs), on-demand
   scan, agent and `c4model init`/`render` buttons, House logo.
5. **Next** — ripwire section: `ripwire <root> --report` / `--communities`
   for modules and cycles, cached with the scan; hidden without ripwire.
   Decide the output contract (ripwire prints XML/markdown, not JSON) before
   building.
6. **Later** — stale marker when HEAD moves while the view is open; a
   generated Mermaid container diagram from `architecture.yaml`.

## Verification

- `pnpm --filter @axn-term/desktop test` (model tests, i18n catalog checks)
- `pnpm typecheck`
- `cargo test --lib cli` (skill registry)
- Manual: enable the plugin, open the view in a repo with and without
  `.axn-dev/`, with axn-dev missing from PATH.
