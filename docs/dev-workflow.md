# dev-workflow plugin

A session-view plugin that adds a *meta* workflow layer on top of coding
agents. Agent CLIs (Devin, Claude Code, Mistral Vibe, …) can run workflows
internally; this plugin tracks a **workflow state outside the agent** — in a
repo file or in plugin storage — so the terminal itself knows which phase a
piece of work is in, can gate transitions on human approval, and can launch
the right agent (model + prompt) for the phase being entered.

Typical flows:

- **Speckit-style**: `plan → plan-review → implement → review → qa`. The
  planning agent writes `plan.md`/`specs.md`/`tasks.md`; the human reviews
  them in `plan-review` (no agent — a pure gate); `implement` launches the
  implementation agent.
- **Offices**: each state is an "office" with its own agent persona — a
  planning office that interrogates the user until the spec is complete,
  then hands over to an implementation office, then a review office.

## Design principle

The plugin is deliberately meta: it never parses agent output. Launching an
agent means *typing the right command into the shell* (or a sub-shell tab).
Once running, the existing agent plugins take over — `devin`/`claude` match
`session.process` via `processPattern` and provide task lists, progress,
idle-attention flags, and session resume. The workflow plugin only owns
state transitions and the launch of a state's named actions.

Actions are **offered, not orchestrated**: a named action is a button
available while in a state — there is still no `needs:`/DAG, no artifacts,
no fan-out. If something is a phase with its own handoff, model it as a
state, not an action. The pipeline layer sits *between* states, not inside
them:

- `auto: true` — the state's "on-enter" hook; fires every time the state is
  entered (start, `axn-workflow move`, board chevrons, an agent's
  `axn-workflow-state[<token>]:` marker, a `when:` edge).
- `when:` on a transition edge — a check/var-gated edge that *fires itself*
  the moment its condition holds and refuses interactive and agent-driven
  moves until it does. This is what turns a declared flow into a
  self-driving pipeline: a check result or a var marker lands, the
  satisfied edge moves the session on, the entered state's `auto` actions
  fire, and the loop repeats. A trail guard stops repeating cycles and a
  `max-auto-moves` backstop (default 40) bounds long runs.
- `retry`/`timeout`/`on-fail` on actions — failure becomes routing
  (retry the step, or route to a state), not a dead badge; on agent
  actions `timeout` is a launch-to-settle watchdog.

## Configuration (plugins.yaml)

```yaml
dev-workflow:
  enabled: true              # opt-in (defaultEnabled: false)
  workflows:
    speckit:
      title: Speckit         # display name (default: the key)
      tracking:
        file: .axn/workflow.yaml   # repo-relative state file; omit for plugin store
        format: yaml               # json|yaml — default: inferred from extension
      states: [plan, plan-review, implement, review, qa]
      start: plan                  # initial state (default: first in `states`)
      vars:                        # optional declared inputs (see below)
        mr: { kind: mr, required: true, label: Merge request }
      transitions:                 # optional allowlist; absent = free movement
        plan: [plan-review]        # only restricts listed source states —
        plan-review: [plan, implement]  # unlisted states (implement…) move freely
        qa:                        # an edge may carry a when: gate — it
          - { to: done, when: { check: qa } }            # self-advances when met
          - { to: fix,  when: { check: qa, status: failed } }
      card:                         # optional kanban-card content
        fields: [summary, ticket, vars, navigation, actions]
      steps:                       # per state: a map of named actions
        plan:
          description: "Draft and critique the plan"  # reserved key — describes the state
          draft:
            agent: { cli: devin, model: opus, args: "--permission-mode accept-edits" }
            prompt-file: .specify/prompts/plan.md   # or prompt: "…" inline
            auto: true           # fire every time this state is entered
          critique:
            agent: { cli: claude }
            run-in: sub-shell      # shell | sub-shell | headless (default: shell)
            prompt: "Review plan.md adversarially."
          spec-lint:
            command: "sh .ci/spec-lint.sh"   # exit code → check result
            run-in: headless
            retry: 1               # relaunch once on failure (default: 0)
            timeout: 120           # s stuck 'running' → failed (default: none)
            on-fail: fix           # route to this state when retries run out
            description: "Lint the spec files"   # leads the Run button's tooltip
        plan-review: {}            # no actions → human approval gate
        implement:
          agent: { cli: claude, model: sonnet }
          prompt: "Implement the approved plan in specs/."
          description: "Implement the approved plan"  # flat form: describes the state
        qa:
          command: "sh .ci/qa.sh"
```

`workflows` is a free-form map in the plugin's plugins.yaml section. It is
edited by hand — the declarative `settings` fields only cover scalars.

`card.fields` controls the extra content shown on this workflow's kanban
cards. The default is `[summary, ticket, vars, navigation, actions]`; omit a
field to hide that section. `summary` shows the session summary, `ticket`
shows Jira/forge enrichment, `vars` shows editable workflow variables,
`navigation` shows the previous/next state controls, and `actions` shows the
state's Run buttons. The session name and process icon, plus the remove
control, remain available so cards are still identifiable and manageable.

`steps.<state>` is a **map of named actions**. Two sugar forms are
recognized: a step value carrying `agent`/`command`/`prompt`/`prompt-file`/
`run-in` parses as a single anonymous action (named `default`), and a bare
string is shorthand for `{ command: <string> }`. Action names that collide
with the spec keys (`agent`, `command`, `prompt`, `prompt-file`, `run-in`)
are not usable — their presence switches the value to the flat form.

Every action accepts `description` — a human-facing sentence about what the
step does. It leads the Run button's tooltip, and for a state's single
action it also shows in the session banner. In the named-actions map a
reserved `description` key (not an action name) describes the state
itself: it renders in the banner next to the workflow/state title in a
lighter tone, ellipsized when long, full text on hover. A
description-only step (`plan-review: { description: "…" }`) is a
documented human gate — same as `{}`, but self-explanatory.

In a named-actions map, `on-fail`, `retry` and `timeout` also work as
*state-level defaults*: reserved keys on the step map apply to every
action of that state that doesn't set its own.

## Gated transitions (`when:`)

An entry in a `transitions` list is either a bare target name or
`{ to: <state>, when: <condition> }`. The condition is an AND of:

```yaml
when:
  check: qa           # a command action's check — bare name resolves
                      # against the edge's source state; `state:name`
                      # references another state's check
  status: failed      # expected check status (default: ok)
  var: verdict        # a workflow var — camelized like declared keys
  equals: approve     # …expected value (default: merely set/non-empty)
  eval: score         # an eval record — `state:name` works too; requires
                      # verdict 'pass'
  min: 0.8            # …and optionally a minimum eval score
```

A `when:` edge does two jobs at once:

- **Gate** — interactive moves (`axn-workflow move`, chevrons,
  drag-and-drop, context menu) to its target are refused until the
  condition holds (`requires check 'qa' = ok` explains why); several edges
  to one target satisfy disjunctively, and an unconditioned edge to the
  same target leaves the move free. Agent-driven moves (state marker,
  tracking file) stay exempt from the `transitions` allowlist but are
  *not* exempt from `when:` — a move onto a `when:`-gated target with the
  condition unmet is refused with a warning attention flag. That makes the
  gate unbypassable by the agent itself.
- **Trigger** — the plugin re-evaluates the current state's `when:` edges
  after every check result, every var or eval change, and on every state
  entry; a satisfied edge moves the session on by itself and the entered
  state's `auto` actions fire — a sequential pipeline that runs itself.
  When *several* edges are satisfied at once the pipeline holds and flags
  the session as ambiguous rather than picking by declaration order
  (autopilot does the same). Auto-moves log their reason and are guarded
  two ways: a trail detects a repeating cycle of any length (three
  back-to-back repeats of the same segment — `a → b → a → b → a → b`),
  and a backstop stops a non-repeating wander past `max-auto-moves`
  consecutive hops (default 40; per workflow). Either trips a warning
  attention flag; any manual move re-arms the guard. Edges without
  `when:` never fire on their own.

A state entered through a `when:` edge treats the move as final — if the
edge moved the session on, the *skipped* state's auto actions don't run.

## Failure handling on actions

Three optional fields shape what a failed action does next — on command
actions they watch the exit-code check; on agent/prompt actions a
successful launch records a `running` check, so `timeout` becomes a
launch-to-settle watchdog (settling = the session moving on):

- `retry: <n>` — on `failed`, relaunch the action up to `n` more times;
  the check keeps an `attempts` count. A retry's re-run records `running`
  again, so `when:` edges waiting on `failed` can't fire mid-retry.
- `timeout: <seconds>` — a check that sits `running` past the limit is
  recorded `failed` (with `timed out after <n>s`); the process itself is
  not killed — the badge and the gates just stop waiting for it. On an
  agent action this is how you bound a stuck or looping agent.
- `on-fail: <state>` — once `retry` is exhausted, the session moves to
  this state (an auto-move, same as a `when:` edge — the tracking file is
  updated and the entered state's `auto` actions fire).

Across an app restart the persisted binding survives but timers do not —
on session (re)bind, `running` checks re-arm their `timeout` for the
remaining window (already-expired checks fail immediately), and an
autopilot-launched agent action without a check gets a `running` record
so its watchdog supervises it again (expiry → `retry` relaunches it).

Both are then followed by `when:`-edge evaluation, so `on-fail` and a
`when: {status: failed}` edge are two ways to write the same route —
prefer `on-fail` for the per-action failure route and `when:` for gates
that combine checks and vars.

## Agent personas

`agent:` accepts three forms:

```yaml
# inside workflows.<id>.steps:
  plan: { agent: { cli: devin, model: opus } }   # inline spec (as before)
  review: { agent: reviewer }                     # persona reference
  refine: { agent: { profile: reviewer, model: sonnet } }  # + overrides
```

A bare string — or the `profile` key inside the map — names a persona
declared under `agents.personas` in plugins.yaml (the built-in `agents`
plugin owns that section and mirrors it into the shared `agentRegistry`,
so the reference works even when the plugin's rail view is disabled).
Persona fields (`cli`, `model`, `args`, `instructions`,
`instructions-file`) are defaults underneath the step's own, and a
persona's `prompt`/`prompt-file` are defaults for the action's prompt —
the step's own `prompt:`/`prompt-file:` win.

An unresolved name degrades to `cli: <name>`, so `agent: claude` keeps
launching the claude CLI with no personas configured — a workflow file
never hard-depends on the agents plugin.

### Kickoff prompt vs. instructions

`prompt`/`prompt-file` is the **first message** the agent sees — the task
kickoff. `instructions`/`instructions-file` is the persona's persistent
identity/context (what other tools call system prompt, rules, or developer
instructions). Delivery is owned by each agent plugin's launcher
(`registerAgentLauncher`), not the workflow layer:

- **claude** — `--append-system-prompt-file <path>` for a file,
  `--append-system-prompt <text>` inline (claude reads the file itself).
- **codex** — `-c developer_instructions="…"` config override (the file
  is resolved to text; `AGENTS.md` keeps working natively).
- **agy** (Antigravity CLI) — prompts are only read from `-p`/`-i`/stdin,
  so the launch line is `agy … -i <prompt>`; instructions fold into the
  first prompt.
- **devin** / **unregistered CLIs** — instructions fold in ahead of the
  seed prompt.

Both fields are also accepted on a step's `agent` map and take precedence
over the persona's.

## Workflow variables

A workflow may declare input variables under `vars:` — a map
(`vars: { mr: { kind: mr, required: true, label: …, hint: … } }`, a bare
string value is shorthand for `{ label }`) or a list of `{ key, … }`.
Declared keys are camelized (`mr-url` → `mrUrl`).

Values are set when the workflow starts —
`axn-workflow start mr-review <url>` fills declared vars in order,
`key=value` pairs set them by name — via the editable fields on the kanban
card, via `axn-workflow set <var> <value>`, or agent-side via the whole-line
output marker `axn-workflow-var[<token>]: <key> <value>`. They persist in the
session binding (`pluginState.vars`) and mirror onto cards
(`WorkflowInstance.vars`) so closed-session cards keep showing them.

Vars reach actions two ways:

- **Templates** — `{{key}}` in `command`, `prompt` and `prompt-file`
  substitutes the value (built-ins `state`, `workflow`, `action`, `cwd`,
  `tracking`, `model`, `promptFile`, `workflow_token` win name collisions).
  In `command`, a value always arrives as one literal shell word, also
  inside `"…"` or `'…'` (the quote is closed and reopened around it);
  placeholders inside backticks, `${…}`, `$((…))`, `$'…'` or a heredoc
  are refused — use the environment var instead.
- **Environment** — every launched action runs as
  `AXN_WORKFLOW=<id> AXN_STATE=<state> AXN_ACTION=<name> KEY=<value> … <cmd>`
  (camelCase/kebab keys → SNAKE), for `shell`, `sub-shell` and `headless`
  alike — a `command:` script reads `$MR`, an agent passes the vars to
  whatever it spawns. `AXN_*` namespaced built-ins can't be shadowed by a
  user var.

A `command` whose first word is `axn-*` is dispatched through the
hidden/plugin command pipeline — the same as a typed line — instead of
reaching the shell verbatim (a literal `axn-git` would just be
`command not found`). A swallowed command records the check as `done`;
a replacement line (`axn-install` → `axn-term install …`) runs in the
shell and reports its real exit code. Anything else passes through
unchanged, so a bogus `axn-foo` still fails honestly with 127.
(`run-in` must be `shell` for dispatch — sub-shell/headless actions
run outside the session input path.)

`kind: mr` marks a value as a merge/pull-request reference — a GitLab MR
url (`…/-/merge_requests/123`), a GitHub PR url (`…/pull/45`) or a bare
`!123`/`#45`/`group/proj!123`. Setting it also derives companions
`<key>_iid`, `<key>_url`, `<key>_project`, `<key>_host` — scripts read
`$MR_IID` directly. Card fields render such values as compact
`!123`/`#45` chips (full url on hover, click opens), and any other
`http(s)` value shortens to host/path. Required-but-empty vars get a `*`
marker; `axn-workflow start` refuses to start until they're supplied.

The MR-row review button and the ticket `worktree: true` button run as
**background tasks** (`app/backgroundTasks.ts`): the fetch, worktree and session
spawn carry on when you leave the view, the button's *preparing…* / *failed*
state lives in the task store (a view that opens again shows it), and the
finished session only takes focus if you are still on the view you clicked in —
otherwise it joins the session panel in the background. A failure keeps its
message until you close it. Plugins start one with
`runBackgroundTask({ key, label, run: ({ stillHere }) => … })` (one running task
per key; resolve to an error message or nothing).

`kind: ticket` offers the workflow as a button on a ticket — in the
tracker views' detail drawer (Jira, GitHub/GitLab issues) and on the hover
card of a ticket key. Like `kind: mr` it is opt-in: the var must be
`required: true`. Optional `source` (`jira`, `gh-issues`, `glab-issues`)
limits it to one tracker; optional `when` limits it by the ticket's
`type`, `category` (`new`/`indeterminate`/`done`) and `project` (each a
string or a list, case-insensitive; a fact the ticket does not carry —
a key seen in terminal text — fails a condition on it). The button binds
the workflow in the session the click came from with the ticket key in the
var, then enters the start state (what `axn-workflow start <wf> <key>`
does); a session already bound to another workflow refuses. With
`worktree: true` on the workflow it instead does what "Start worktree"
does — picks the repo, creates or reuses the ticket's worktree — and binds
the workflow in a new session there (the clicking session is untouched);
the button is hidden while the worktrees plugin is off.

```yaml
workflows:
  implement:
    title: Implement ticket
    vars:
      ticket: { kind: ticket, source: jira, required: true, when: { type: [Story, Bug], category: [new, indeterminate] } }
```

## Ticket link (`tickets`)

A workflow can follow an issue tracker: `tickets.source` names a plugin
that publishes `<source>.status` / `<source>.statusCategory` fields (card
enricher) and a ticket source — `jira`, `gh-issues` or `glab-issues`.
`var` is the workflow var holding the ticket key (default `ticket`),
`status-map` maps tracker statuses (case-insensitive) to the state a ticket
in that status enters at; each mapped state covers the states up to the
next mapped one. Unmapped statuses fall back to the category: `new` → the
start state, `indeterminate` → the states between, `done` → the last
state. A session whose state lies outside its ticket's range gets a drift
badge (never moved automatically). `query` lists tickets without a session
as backlog cards in their entry state; searches page through all results.

Jira (JQL; status = the Jira status):

```yaml
tickets:
  source: jira
  query: project = PAY AND sprint in openSprints() AND assignee = currentUser()
  status-map:
    To Do: triage
    In Progress: implement
    In Review: review
    Done: done
```

GitHub (issue search syntax; status = the Projects v2 `status-field`
value of the issue's project — `gh-issues: projects` narrows which —
else `opened` / `closed`; needs `gh auth refresh -s read:project`):

```yaml
tickets:
  source: gh-issues
  query: repo:acme/api is:issue is:open assignee:@me
  status-map:
    Todo: triage
    In progress: implement
    In review: review
    closed: done
```

GitLab (REST issues filter; status = a `glab-issues: status-labels` label,
else the value of a `status-scope` scoped label like `workflow::In review`,
else `opened` / `closed`):

```yaml
tickets:
  source: glab-issues
  query: scope=assigned_to_me&state=opened&labels=backend
  status-map:
    opened: triage
    Doing: implement
    In review: review
    closed: done
```

Forge ticket keys are `host/project#iid` (`github.com/acme/api#12`).

## State tracking

The state of record lives **in the session's `pluginState`**
(`sessions[].pluginState['dev-workflow']` in `state.json`) — persisted,
restored on reload, and dropped with the session. It carries
`{workflow, state, updated, history}`.

Optionally, `tracking.file` declares an **agent-writable file mirror** per
workflow: relative paths resolve against the repo toplevel
(`git rev-parse --show-toplevel` via `backend.execGit`), falling back to the
session cwd outside repos; absolute paths are used verbatim. The file's
extension picks the encoding — `.json` → JSON, anything else (`.yaml`,
`.yml`) → YAML. Every transition mirrors the record
`{workflow, state, updated, history: [{state, at}]}` to it through
`backend.readFile`/`writeFile`/`statPath`.

Two agent-driven move channels exist. Neither is gated by the
`transitions` allowlist (that constrains interactive moves only), but a
`when:` on the target edge *does* gate them — a move onto a gated target
with its condition unmet is refused with a warning attention flag and the
state stays put (see [Gated transitions](#gated-transitions-when)):

- **File write** — with `tracking.file` configured, an agent flips the
  `state:` field and the change is picked up via the shell-output debounce,
  validated against `states`; invalid content raises a warning attention
  flag and is not applied. The resolved path is exposed to steps as the
  `{{tracking}}` template var.
- **Output marker** — an agent prints a whole line
  `axn-workflow-state[<token>]: <state>` on its stdout; the plugin adopts
  declared states from `onOutput`. Works with or without a tracking file (a
  configured file is kept in sync). The whole-line anchor keeps prose
  mentions from triggering it.

**Marker token.** Every output marker carries the binding's token in
brackets. It is 16 random hex characters minted when the session binds to a
workflow (a fresh one when it re-binds to another workflow, dropped on
`axn-workflow stop`), stored in `pluginState.token`, and handed only to what
the workflow launches: the `AXN_WORKFLOW_TOKEN` env var and the
`{{workflow_token}}` template var. Marker-shaped lines without the token —
or with another binding's — are ignored (and logged), so text that merely
passes through the terminal (`cat` of a hostile README, a build log, an MR
description) cannot move the workflow, fire actions or set vars. From a
shell or script: `echo "axn-workflow-state[$AXN_WORKFLOW_TOKEN]: review"`;
in a prompt template: `axn-workflow-state[{{workflow_token}}]: review`.

Three more whole-line markers complete the agent-facing channel:

- `axn-workflow-check[<token>]: <name> <rc>` — report a check result for
  the named action of the current state
  (`axn-workflow-check[<token>]: <state>:<name> <rc>`
  addresses another state's action — the form the shell trailer emits so a
  check that outlives a move still lands correctly). Recorded under
  `checks` like a plugin-run result.
- `axn-workflow-run[<token>]: <name>` — ask the plugin to fire the named action of
  the current state, the agent-side equivalent of its Run button.
  `sub-shell`/`headless` actions dispatch regardless of the foreground
  process; `shell` actions follow the same rules as the button (prompt
  injection into a running same-cli agent, refused under a foreign
  process — a warning attention flag explains the refusal).
- `axn-workflow-var[<token>]: <key> <value>` — set a workflow var from a step or
  agent (e.g. a computed branch or a verdict path). `kind` derivation
  applies for declared vars; undeclared keys store verbatim.

Every confirmed transition also mirrors into `appState.instances`
(`pluginData['dev-workflow']`) — the kanban view's data source.

## Commands

One command, `axn-workflow <subcommand>`.

| Command | Effect |
|---|---|
| `axn-workflow start [name] [arg\|key=value …]` | Bind the session to a workflow (arg required when several are defined) and enter its start state. Trailing args fill declared `vars` — bare values in declaration order, `key=value` by name; missing `required` vars refuse the start. When the value for the workflow's `kind: mr` var is an MR (`<url>`, `!N`, `#N`), it checks the var's `when` against your role, fetches the MR head into a `wt/mr-<iid>` worktree, opens a session there and binds it — the same as the MR-row button; inside that worktree it binds in place. |
| `axn-workflow set <var> <value>` | Set a var on the bound session (kind derivation applies); completion lists declared var keys. |
| `axn-workflow move <state>` | Validate + persist the transition — the entered state's `auto` actions fire; everything else waits for Run. |
| `axn-workflow run [action]` | Run a named action of the current state (arg optional when the state has exactly one). Shell actions are returned as the replacement command line — the real command, check trailer included, is what gets typed. |
| `axn-workflow view` | Open the session's pipeline tab (lanes + checks + evals + autopilot). |
| `axn-workflow auto [until <state>\|stop]` | Autopilot: launch the current state's actions and advance through open transitions until `<state>` (default: the last state). A failed check, an ambiguous branch, or unmet eval gates stop it and flag the session. `stop` disarms without moving. |
| `axn-workflow [status]` | Echo current workflow + state (+ an autopilot marker while armed) + the state's check results. |
| `axn-workflow stop` | Clear the binding (state record is kept). |

Tab completion: the subcommand, then workflow names for `start`, declared
var keys for `set`, state names for `move`, action names of the current
state for `run` — via the `completeArg` extension on `PluginCommand`.

## Action launch model

Per action, `run-in` selects where it runs:

- `shell` (default) — the rendered command replaces the typed line and runs
  in the session's main PTY; the agent becomes the foreground process.
- `sub-shell` — `ctx.openSubShell(command, cwd, label, agent?)` opens a
  labelled sub-shell tab seeded with the command and returns its tab id.
  Command actions run one-shot so the tab's exit code is the check result;
  agent actions append `; exec $SHELL -l` so the tab stays usable after the
  seed exits, and a resumable agent cli (`devin`/`claude`/`agy`/`codex`
  — resolved through `profile` references too) marks the tab `agent` so
  re-spawns resume the conversation instead of re-seeding.
- `headless` — one-shot via `ctx.exec`, no terminal — fire-and-forget
  (`sh .ci/qa.sh`, `devin -p`, notifications).

### Check results

A `command` action's exit status is recorded in the session binding under
`checks['<state>:<name>'] = { status, rc?, at, message?, attempts? }` with
`status: running | ok | failed | done`. Results drive the pipeline: a
`when:` edge can gate and self-advance on them, `retry`/`on-fail` react to
`failed`, and `timeout` turns a stale `running` into `failed` (see
[Gated transitions](#gated-transitions-when) and
[Failure handling](#failure-handling-on-actions)). A check landing for a
state the session already left is still recorded (cross-state references
can read it) but its retry/on-fail are not relaunched. The capture
channel depends on `run-in`:

- `shell` — the typed line gets a trailer
  `; rc=$?; printf '\naxn-workflow-check[%s]: %s:%s %d\n' <token> <state> <name> "$rc"`;
  the marker is scanned back out of PTY output (whole-line, chunked
  safely).
- `headless` — `ctx.exec` rejects on non-zero; the rejection's message
  (first stderr line) becomes the check's `message`.
- `sub-shell` — `ShellApp` routes `backend.onSubshellExit` to the plugin's
  `onSubShellExit(ctx, tabId, exitCode)`; the plugin correlates the tab id
  `openSubShell` returned. The web backend reports `null` (no exit code on
  its disconnect frame) → recorded as neutral `done`, not success/failure.
  Enter re-runs in the tab keep updating the badge — the pending mapping
  outlives the first exit.

A state's checks are discarded when the state is (re-)entered — a stale
green `spec-lint` from two visits ago is worse than none. Agent actions
record no implicit check (the plugin can't observe conversational
success); an agent that wants to report one prints the
`axn-workflow-check[<token>]:` marker itself.

### Evals

Evals are named pass/fail(+score) results recorded per state under
`evals['<state>:<name>']` — the gate inputs for branched autopilot runs.
Two ways to record one:

- a `command` action's `eval: <name>` field mirrors its exit status as
  `{ verdict: 'pass'|'fail', score: 0|1 }` once the check settles;
- a whole-line `axn-workflow-eval[<token>]: <name> <pass|fail|score>` output
  marker (same token guard as the other markers) — `<state>:<name>`
  addresses another state, a trailing number is the score, a bare number
  counts as a passing score (`0.72` → `{ verdict: 'pass', score: 0.72 }`).

Transition targets gain an optional `when` gate in the config:

```yaml
transitions:
  check:
    - { to: pass, when: { eval: score, min: 0.5 } }
    - fail          # unconditioned = default branch
```

`when.eval` names an eval recorded under `<from>:<name>`; `when.min`
additionally requires its score. Gates constrain **autopilot only** —
interactive moves (banner, board, `axn-workflow move`) stay free, the user
is always allowed to override.

### Autopilot

`axn-workflow auto` (or the pipeline tab's "run to end") arms
`binding.autopilot`. From then on every settle event — a check or eval
landing, a transition — advances the run: launch the state's un-started
actions, wait on running checks, and move through the single satisfied
transition target. Command actions settle via their check; agent actions
settle by printing a state marker (the workflow waits — the agent drives).
Multi-target states are an XOR branch: a satisfied `when` gate wins,
unconditioned targets are the default when no gate passes. The run stops —
disarming and flagging the session — on a failed check, unmet gates with
no default, more than one open target, or `auto stop`. `until <state>`
caps the run.


Agent command presets (`cli: devin|claude|vibe`) render the right flags;
a raw `command:` template with `{{prompt}}`, `{{promptFile}}`, `{{model}}`,
`{{state}}`, `{{workflow}}`, `{{action}}`, `{{cwd}}`, `{{tracking}}`
placeholders plus any declared var (`{{mr}}`, `{{mr_iid}}`, …) covers
anything else — and `prompt:`/`promptFile` text expands the same vars
(minus `{{prompt}}` itself).
Prompts embed via the base64 `promptArg` trick from `gitReview.ts`, so
arbitrary prompt text survives `sh -c` quoting.

| Agent | Interactive seed | Headless | Model flag | Resume |
|---|---|---|---|---|
| devin | `devin --model X -- "<prompt>"` / `--prompt-file` | `devin -p` | `--model` | `devin -r <name>` / `-c` |
| claude | `claude --model X "<prompt>"` / `--append-system-prompt` | `claude -p` | `--model` | `claude -c` |
| vibe | command template | via template | via `args:` | — |

## UI surfaces

- **Session banner** (`ctx.setBanner`): `<workflow title> · <state>` —
  non-dismissible (`dismissible: false`), stays while the session is bound
  and is cleared by `axn-workflow stop`. The banner always renders both
  prev/next chevron actions (`SessionBanner.actions`) **before** the state
  name — the unavailable edge renders `disabled` instead of disappearing, so
  state-name length never shifts the controls. `SessionBanner.trailingActions`
  carries one `▶ <name>` button per action of the current state (`run:<name>`
  ids; the anonymous sugar action renders `Run agent`/`Run step`). Command
  actions append a compact check badge to the label (`…` running, `✓` ok,
  `✗` failed, `•` done-without-rc) and the last result joins the tooltip.
  Clicks route to the plugin's `onBannerAction` hook (`prev`/`next`/
  `run:<name>`). Each button is process-aware (`actionRunInfo`): while a
  foreign foreground process owns the terminal it renders `disabled` with
  the reason as its tooltip, and while the action's own agent is already
  running it becomes `Send prompt` — `onOutput` re-renders the banner
  whenever that eligibility flips or a check lands.
  Errors during moves surface as session attention, not by replacing the
  state banner.
- **Pipeline tab** (`renderSessionTab`, `kind: 'plugin'` session tab): one
  lane per declared state in `states` order — a status dot (running pulses,
  failed red, passed green, pending muted), the current lane accented.
  Lanes list their actions (Run button + last check badge on the current
  lane), their eval chips, and their declared transition targets as `◇
  <state>` chips — gated edges show their `when` in the tooltip and stay
  dashed until the eval passes. The header carries the workflow title,
  vars, and the autopilot control ("run to end" / "running to <state>" +
  stop); a history strip trails the visited states at the bottom. Opened
  via `axn-workflow view`, the banner's `pipeline` button, a board card's
  `pipeline` button — or automatically in the background on every state
  entry.
- **Session row** (`renderRow`): compact state chip next to the session name.
- **Session context menu** (new `sessionMenuItems` hook): "Start workflow"/
  "Start: <name>", or when bound one "Run <name>" row per action of the
  current state + "Workflow <id> → <state>" move rows + "Stop workflow".
- **Rail** (`renderRail`): icon + active-workflow count.
- **Kanban view** (`renderView`): columns = the workflow's declared states
  (stretched to fill the view, `min-w` + horizontal scroll on narrow windows),
  cards = sessions; clicking a card selects the session (needs `sessions` /
  `selectSession` on the renderView ctx). Card layout: header row with the
  session's process icon (same `sessionIcons` resolution as the session row)
  and name; the session's `summary` (set via `axn-session-summary`) as a
  truncated line directly below the title when set; one editable field per
  declared workflow var (click to edit inline, Enter saves, MR/PR values
  render as `!N`/`#N` chips); a lighter row of plain
  chevrons to the previous/next state at
  the far left/right with a `remove` text button centered (on a live card it
  removes the session from the workflow, on a stale card it removes the
  card); and a stack of full-width `▶ <name>` buttons below — one per
  action of the current state, each carrying a colored check badge and the
  last result in its tooltip (`state: {}` is a human gate and gets none).
  On a transition the entered state's `auto` actions fire (the on-enter
  hook — e.g. `command: axn-focus` pulls the session's main shell back into
  view; `command: axn-git …` opens Git Inspect) — every other action still
  waits for its Run button, and Run never interrupts a running process. `shell` actions need a free
  prompt: while a foreign process owns the terminal the button is disabled
  with the reason in its tooltip (`'claude' is running — stop it to run
  'draft'`). When the action's own agent cli is already foreground, Run
  becomes `Send prompt` and injects the action's prompt via bracketed paste
  + CR — queued by a busy agent, run immediately by an idle one.
  `sub-shell`/`headless` actions launch regardless of the foreground
  process.
  Cards whose session vanished without an `onClose` (state import, replaced
  PTY) are pruned automatically by the always-mounted rail. Cards also move
  via drag-and-drop onto another column — only `transitions`-allowed,
  `when:`-satisfied targets accept the drop (allowed targets highlight
  dashed, disallowed or unmet-gate targets dim). The
  shared `IconButton` (`libs/shell-ui/src/app/IconButton.tsx`, sizes
  `sm`/`md`/`lg`) covers the session header and banner action buttons.

## Merge-request review

A workflow whose `vars` declares a *required* `kind: mr` variable gets a
button labelled with the workflow's `title` (e.g. "MR review") on every MR
row in the gitlab-mr plugin — one per such workflow, so several stay
distinguishable. An optional `kind: mr` var (a development flow that records
its own MR later) gets no row button. The button appears in the full merge-requests
view *and* the per-session MR list.

Which MRs a workflow accepts is a condition on its `kind: mr` var — `when`:

```yaml
mr-review:
  vars:
    mr:
      kind: mr
      required: true
      when:
        role: reviewer        # author | reviewer | other, or a list
```

`role` is your role on that MR, computed per MR from its people (`mrRole`
in `forge.ts`, the "mine" list's rule): an assignee is `author`; a requested
reviewer is `reviewer`; with nobody assigned the creator is `author` and,
when no reviewer is requested either, everyone else is a `reviewer`;
otherwise `other`. On GitHub, people who already submitted a review count as
reviewers (GitHub drops them from the requested list). The forge plugins
own the data: glab-mr and gh-pr keep a per-MR people cache filled by their
overview poll and per-session fetches, and fetch a single MR on a miss
(`createMrPeopleCache`, registered via `registerMrResolver` in
`mrActions.ts`; dev-workflow reads it with `useMrDetails`/`resolveMrDetails`).
A row whose role is not known yet shows only workflows without a `role`
condition; an unknown role in the list matches nothing. Only the *first*
`kind: mr` var counts — it is the one the MR fills. The role is checked when
a workflow starts, not afterwards: a later change of reviewers never stops a
running session. Starting also fills `mr_role` (`{{mr_role}}`, `MR_ROLE`).

No button exists unless a workflow in `plugins.yaml` declares it — axn-term
ships no workflows. The seam is `mrActions.ts`: plugins
`registerMrActions(id, Provider)` at module scope and glab-mr renders each
registered provider component on its rows with `{ mr, env }`
(`env.sessions`/`apiFor`/`selectSession`) — a contribution point like
`workspaceMenuItems`, no import coupling between the plugins. dev-workflow
registers itself at module scope; the button only renders when
`dev-workflow.enabled` and the workflow exists in live `plugins.yaml`.

Clicking it (`startMrReview`):

1. Picks the target workspace: the workspace of the session the click came
  from (`env.selectedSessionId` — the panel's selection when the MR view
  opened, the session itself for a session-level MR row); without one, the
  first workspace (panel order) belonging to the MR's project — either scoped to the repo via the workspace's
  `defaultFolder` (basename matches the project's repo name), or hosting a
  session whose repo matches (`session.repo.remote` contains the project
  fullPath, or the checkout's directory name matches). When no workspace
  matches, an anchored workspace picker pops up (the shared
  `WorkspacePicker` context-menu component) and the review session opens in
  the workspace you choose.
2. Resolves a session in that repo to run git through (`mrReviewSession`):
  the clicking session when it is in the project, else an exact `origin`
  match, else a checkout named after the project, else a remote containing
  the project path — with several clones of one repo the review hangs off
  the one you work in, not the first match. Errors surface as an attention
  flag; the current session is never touched.
3. `git fetch origin <ref>` — `merge-requests/<iid>/head` for GitLab urls,
  `pull/<iid>/head` for GitHub — then the worktree at the worktrees-plugin
  location (`<repo-parent>/worktrees/<repo>-mr-<iid>`), so `axn-dev`
  discovers it. The worktree is on the MR's **source branch** when that is
  safe: the branch is fetched and its `origin/<branch>` tip is the MR head
  (a fork's same-named branch is not), and there is no local branch of that
  name yet (`worktree add --track -b <branch> <dir> origin/<branch>`) or a
  free one already at the head. Then `git pull` works and the branch-based
  MR lookup (the session's MR chip) finds the MR. When the branch cannot be
  used — checked out in another worktree, or a local branch that differs
  (never reset) — the user is asked (`ctx.confirm`) whether to review the
  head commit instead, on `wt/mr-<iid>` (`worktree add <dir> -B wt/mr-<iid>
  <head sha>`, with `origin/<branch>` set as its upstream); without a UI to
  ask in it takes that fallback with a warning. A fork MR, or an MR whose
  source branch is unknown, takes the head commit on `wt/mr-<iid>` directly,
  with nothing to ask.
  `<repo>` is always the main checkout — a session sitting in a linked
  worktree is mapped back through `git rev-parse --git-common-dir`
  (`mainCheckoutOf`), so the review worktree never nests under
  `worktrees/worktrees/`.
  Re-reviewing reuses the existing worktree: one that tracks
  `origin/<branch>` fetches that branch and fast-forwards to it, an older
  `wt/mr-<iid>` one without upstream to the fetched MR head
  (`git merge --ff-only`); a worktree that cannot be fast-forwarded (local
  changes, rewritten history) stays as-is and the session gets a warning
  that it may be out of date;
  failures surface as a red `failed` state on the button *and* a modal
  dialog with the message, selectable and with a Copy button (Esc or a
  click that starts and ends on the backdrop dismisses; the `failed` label
  persists for retry), not only as a session attention flag. A rejected
  launch is reported the same way — no silent `preparing…` flicker. While
  the fetch + worktree + spawn run, the button shows a `preparing…`
  spinner.
4. `openSession(worktree, '!123 title', workspaceId)` opens a fresh session
  in the chosen workspace — the name is kept as the session's custom name,
  so the shell's terminal title does not replace it; the
  plugin's `onSessionOpen` consumes the staged entry from
  `pendingReviews`, stores the MR vars (`mr` = url plus derived
  `mr_iid`/`mr_url`/`mr_project`/`mr_title`/`mr_branch`/`mr_target`,
  `worktree`, `branch`) and enters the workflow's `start` state. Because
  the session's cwd is a linked worktree, the worktrees plugin's
  `onSessionOpen` probe also stamps `pluginState.worktrees.worktree` —
  the `⎇` badge and worktree menu items appear without it having created
  the worktree.
5. The entered state's actions marked `auto: true` fire automatically —
  on start once the session's first output arrives (all start paths — the
  review button, `axn-workflow start`, menu start), and on every later
  state entry (immediately). Unflagged steps still launch via the Run
  affordance. Typical auto steps are `command: axn-git
  origin/{{mr_target}}` — opens Git Inspect with a "Changes vs
  origin/<target>" section (the merge-base diff — what the MR would
  change) — and `command: axn-focus` to pull the main shell back into
  view on a human-gate state.

A minimal review workflow is pure config:

```yaml
dev-workflow:
  enabled: true
  workflows:
    mr-review:
      title: MR review
      states: [inspect, review, verdict]
      vars:
        mr: { kind: mr, required: true, label: Merge request }
      steps:
        inspect:
          command: axn-git origin/{{mr_target}}   # Git Inspect + compare diff
          auto: true                  # fires when the session binds
        review:
          agent: { cli: claude }
          prompt: "Review MR {{mr}} ({{mr_title}}): diff vs {{mr_target}} in this checkout."
          run-in: sub-shell
        verdict:
          command: axn-focus          # human gate — back to the main shell
          auto: true                  # on-enter: fires on every transition in
```

The same path works from a shell without the gitlab-mr plugin:
`axn-workflow start mr-review https://gitlab.com/g/p/-/merge_requests/114`
binds the current session with `mr` + companions pre-filled (no worktree
created — the start-args path just binds).

## Platform/API additions

- `SessionViewPlugin.sessionMenuItems?: (ctx) => MenuItem[]` — contributed
  rows in `SessionContextMenu` (mirrors `repoMenuItems`).
- `PluginCommand.completeArg?: (ctx, prefix) => string[] | Promise` —
  dynamic argument completion alongside `argCompletion`.
- `PluginApi.readFile`/`writeFile`/`statPath`/`mkdir` — session-scoped fs
  access (`mkdir` needed because fs-write doesn't create parent dirs).
  On the web session host, fs mutations run as the PTY user via `setpriv`
  (same as `exec`), so plugin-created files are owned by the shell user and
  stay agent-writable.
- `PluginApi.openSubShell(command?, cwd?, label?, agent?)` — returns the
  new tab/PTY id and forwards the `agent` marker so office tabs resume
  conversations.
- `SessionViewPlugin.onSubShellExit?: (ctx, tabId, exitCode) => void` —
  fired when a session sub-shell exits; `ShellApp` routes
  `backend.onSubshellExit` (ptyId → owning session → enabled plugins).
  Desktop reports the real exit code, web `null`.
- `renderView` ctx gains `sessions` (id/name/workspaceId/cwd) and
  `selectSession(sessionId)` for kanban → session jumps.
