---
name: axn-term-architecture
description: Write or update a repository's curated architecture for axn-term's Architecture dashboard — `.axn-dev/architecture/architecture.yaml` (components, responsibilities, paths, dependencies) and C4 decompositions under `.axn-dev/c4model/`. Use when asked to "describe the architecture", "fill the architecture dashboard", "write architecture.yaml", "map the components", or to check that the curated architecture still matches the code.
---

# Curated architecture for the axn-term dashboard

axn-term's **Architecture** tab (session right-click menu → Architecture;
opt-in via `architecture.enabled: true` in `~/.axn-term/plugins.yaml`) shows
the session's repository in two clearly separated halves:

| Half | Source | Who writes it |
|------|--------|---------------|
| **Curated** | `.axn-dev/architecture/architecture.yaml`, `.axn-dev/c4model/<slug>/` | people and agents — committed to the repo |
| **Inferred** | `axn-dev c4model scan` (tree, manifests, README, source counts) | read off the tree on request (Scan repository), cached per repo root + commit |

Your job is the curated half. The inferred half is facts; the curated half is
the design. Never copy inferred numbers into the curated file, and never
describe something in the curated file that you have not seen in the code.

## architecture.yaml

```yaml
system:
  name: axn-term
  description: Terminal app with a shared React UI over desktop (Tauri) and web backends.
components:
  - id: shell-ui            # stable, kebab-case, unique
    name: Shell UI
    kind: library           # free text: app, library, service, database, external, …
    description: Protocol-agnostic UI — terminals, session panel, plugins.
    paths: [libs/shell-ui]  # repo-relative files or folders that implement it
    depends-on: [session-backend]
  - id: session-backend
    name: Session backend port
    kind: library
    paths: [libs/session-backend]
```

Rules the dashboard enforces (and shows as warnings):

- every component needs an `id`; ids are unique;
- every `depends-on` entry names another component's `id`;
- every path exists in the checkout — a missing path is struck through.

Keep it at container/component granularity (roughly 5–25 components). A
component's `description` says what it is responsible for, in one or two
sentences; put the reasoning in a C4 level, not here.

## Workflow

1. Ground yourself first: `axn-dev c4model scan --repo .` prints the tree,
   manifests and README excerpt as JSON. Then read the code — entry points,
   build manifests, imports between top-level folders.
2. Write or update `.axn-dev/architecture/architecture.yaml`. Derive
   `depends-on` from real imports/calls, not from names.
3. Validate before you finish: every path exists (`ls` them), every
   `depends-on` id is defined, YAML parses
   (`python3 -c 'import yaml,sys; yaml.safe_load(open(sys.argv[1]))' .axn-dev/architecture/architecture.yaml`).
4. Say what you are unsure of in your reply, not in the file — the file is
   read as fact by the dashboard.

## C4 decompositions

For a C4 view of a change or of the whole system, use the
`c4-decomposition` skill and `axn-dev c4model`:

```bash
axn-dev c4model init --title "Whole system"      # .axn-dev/c4model/whole-system/
# fill levels/01-context.md … 04-code.md (prose + one Mermaid diagram each)
axn-dev c4model render --dir .axn-dev/c4model/whole-system
```

The tab lists every `.axn-dev/c4model/<slug>/` directory, marks each
level as written once it holds more than the stub comment `init` puts there,
and opens levels and the rendered `c4-decomposition.md` in a preview tab
(Mermaid diagrams render there). Its C4 card can also scaffold (`init`) and
render a workdir, or start an agent with this workflow ("Decompose with
agent"); the components card's "Prepare with agent" starts one for
`architecture.yaml`.
