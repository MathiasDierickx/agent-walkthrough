---
name: walkthrough
description: Walk the user through code in VS Code instead of explaining it in chat — a stepped, story-driven tour of a commit, branch, PR, diff, feature or flow, with split editors, diffs, highlighted lines and Mermaid sequence diagrams; or a live tour they watch while you build, in a named, coloured window per worktree. Use whenever the user asks to be walked through, shown or explained code or code changes — "walk me through the last commit", "what changed on this branch", "explain this PR", "show me how X works", "take me through the flow", "/walkthrough", "I want to watch along", "reopen the walkthrough", "I closed the window" — unless they ask for an answer in chat. Args: slug=…, color=…, then the focus.
---

# Walkthrough in VS Code

The helper `wt` sits next to this file: run it as `<this skill's base directory>/wt`
(below: `$WT`). It drives VS Code through the **Agent Walkthrough** extension,
which does the layout, story panel, notes and diagrams. VS Code runs on this
machine, or on another one that opens this machine's files over Remote-SSH: the
user's `~/.config/walkthrough/config.json` says which (`$WT doctor` shows it and
checks the connection). Paths in tours are always paths on the machine you run on.

```bash
WT=<this skill's base directory>/wt
$WT doctor                                    # settings + is VS Code reachable + extension installed
$WT window "Webhook retries" <wt-backend> <wt-frontend>    # named, coloured multi-root window
$WT dir <slug>                                # <tours_dir>/<slug>: tour, base files, notes
$WT base <repo> <base-ref> <dir> <file>…      # base-version copies for diff panes
$WT worktree <slug> <repo> <path> [args…]     # git worktree add, recorded: wt clean removes it with the tour
$WT tour <dir>/tour.json                      # focus the window and start the tour
$WT plan <slug> <plan.md|-> [--root DIR]      # a markdown plan → the "0 · Plan" act of a live tour
$WT live <slug>                               # this session's plans (ExitPlanMode) go to that tour
echo '{"id":"retry","title":"…",…}' | $WT step <slug>   # upsert one step and make it current
$WT set <slug> status=ready                   # top-level fields (status, current, title, …)
$WT go <slug> <step index|id>                 # take the user to a step now
$WT wait-notes <slug>                         # (background) notified when they write a note/comment
```

**Window closed, tour still there?** Never rebuild or re-explore it: `wt ls` (find
the slug, one line per tour) and `wt open <slug>`. That rewrites the window file
if it is gone, opens the named window and resumes: a live tour at `"current"`,
else at the step where they stopped. Two commands, no code read. They can do the
same themselves: the Walkthroughs bar → click the tour, or ⧉ for its window.

VS Code not reachable (`wt doctor` fails, SSH time-out)? Ask the user to wake that
machine or fix the config. The extension shows errors as VS Code notifications
and logs to `<tours_dir>/.ext.log`; you cannot see their screen, so ask what they see.

**Language:** write stories in the user's language (the one they chat in, or what
their CLAUDE.md says); code names stay as they are. Argument names may come in
their language too (e.g. a translated `color=`).

## Arguments

`/walkthrough [slug=<slug>] [color=<color>] [<focus…>]`, in any order. Everything
else is the **focus**: a PR (`#123`, URL), branch, issue key, path or free text
("how does an order come in", "explain the retry logic", "only the frontend").

- **slug** → the folder `<tours_dir>/<slug>/` and the window name
  (`"window"`). Default: derived from the focus (`webhook-retries`,
  `order-intake`). An existing slug is overwritten only after asking.
- **color** → title/status-bar colour of the window: a name (purple, green,
  orange, red, blue, teal, pink, cyan, yellow, gray) or `#rrggbb`.
  Default: stable per slug. Put it in `"color"`; `wt` translates names.
- **focus** → decides the scope: which flows get a diagram, which hops get
  steps, what is skipped. Name what you left out in the first step so they can
  ask for it. A narrow focus ("only the retry logic") still opens with one
  map step that places it in the bigger flow.
- No focus given: ask one short question (which PR, branch or flow?) unless the
  conversation already makes it obvious.

## Mode 1: a live tour while you develop

When the user wants to watch an agent work ("I want to watch along"), the tour is a
**living document**: start it when the work starts and keep rewriting it.
VS Code polls the running tour.json: a changed current step re-opens in place,
other rewritten steps get a ● in the list, and while `"status"` is live
(`planning`, `in-progress`) the window **follows `"current"`**, the step you
are working on. When they navigate themselves, following pauses (status bar
"live (paused)", click to follow again).

1. At the start: `wt live <slug>` (registers this session), then the plan as the
   first act: write it as markdown (sections, ```mermaid diagrams of the
   current and the intended flow, `path/file.ts:12-30` references) and run
   `wt plan <slug> plan.md --root <worktree>`, then `wt tour …/tour.json`.
   Set `"folders"` to every worktree of the slice, plus `"window"` and `"color"`.
   In **plan mode** you write nothing yourself: a PreToolUse hook on ExitPlanMode
   runs `plan.py --hook` and publishes the plan to the tour this session
   registered with `wt live` (and opens its window). With `plan_hook: "all"` in
   the config, plans of other sessions also appear, as `plan-<title>` in the
   Walkthroughs bar; by default they do not.
   Revising the plan rewrites only the plan act.
2. While working (you already know the code: no exploration needed): one step per
   meaningful change (act "1 · Build": test + implementation side by side after
   red→green, a diagram when the design shifts), sent with `wt step <slug>` (the
   step JSON on stdin). Give each step a stable `"id"`: sending the same id again
   rewrites that step in place, so a step that became wrong is replaced instead of
   corrected by a new one. `wt step` makes it `"current"` and the tour
   `in-progress`, atomically; it costs a few hundred tokens per update.
   **Talking with the user while you build.** Start `wt wait-notes <slug>` with
   `run_in_background: true` right after opening the tour: you are notified when
   they write a note or line comment, with only what is new. Answer it (in the
   chat, or by rewriting the step they asked about), then start the wait again;
   nothing written in between is lost. To show them something specific, `wt go
   <slug> <step>`: it jumps there even if they paused following (on a live tour it
   also moves `"current"`), so use it only when it matters, not for every step.
3. At the end: `wt set <slug> status=ready` (following stops) and turn it into a
   review tour (Mode 2): diffs against the base, decisions, risks, tests.

Writing tour.json yourself: atomically (temp file, then rename), so VS Code never
reads half a file. While the user types a note, the window holds back live
updates for a moment; nothing is lost. Diagnostics of the extension: `<tours_dir>/.ext.log`.
`wt show` still shows one layout without a story. Window files live in
`workspaces_dir` (default `<tours_dir>/.workspaces`), never in a repo.

## Mode 2: a review tour (PR, branch, feature slice)

0. **Everything of a tour lives in `wt dir <slug>`** (`<tours_dir>/<slug>/`
   on the machine you run on): tour.json, notes, `base/` copies, the window's workspace file.
   Nothing goes into a repo. If you need a pinned checkout, make it with
   `wt worktree <slug> <repo> <path> --detach <sha>`: `wt clean` (dry run; `--yes`
   deletes) removes idle tours with the worktrees made that way (14 days for done/merged,
   else 30; notes kept in `.archive/`). Set `"status"` to `merged`/`done` when
   the PR lands, so it goes sooner.
1. **Pin the exact state.** Resolve head and base SHAs (for a merged PR, the
   merge commit's first parent is the base). Generate base copies from that
   SHA, not from a moving branch: a ref that moves mid-review turns every diff
   empty. Verify one base file differs from head.
2. **Explore with a cheaper model, write with yours.** Reading code is most of the
   cost of a tour. Hand the sweep to a cheap subagent: the Agent tool with
   `subagent_type: "Explore"` and `model: "haiku"` (or another cheap worker for a
   very large flow). Brief it with the pinned SHAs/worktrees and the focus, and
   ask for a map, not prose: entry points, the call chain with `file:line`
   ranges, data stores and their operations, async hand-offs, failure paths,
   tests per hop, and anything surprising. For a PR: the diff grouped by concern,
   mechanical changes (same pattern ×N) apart from real decisions. Then you read
   **only the ranges you will show** to check them (a cheap model's line numbers
   and claims are leads, not facts), and write the story and diagrams yourself.
   Show a mechanical pattern once, then say the rest can be skimmed.
3. **Draw the flow before the code** (feature slices: always). Works for any
   stack; learn the project's own layers from its README/AGENTS.md first. In a
   Mermaid `sequenceDiagram`, from the external trigger to the last side effect:
   - **entry:** whatever starts it: browser/app, HTTP gateway or load balancer,
     webhook, CLI, cron/scheduler, queue message, DB stream/trigger
   - **the code stack:** framework wrappers → middleware/auth → controller/handler
     → service/use case → repository/adapter. One participant per layer that
     really does something; skip pure pass-throughs
   - **every data store as its own participant**, with the operation on the arrow,
     not just "save":
     - DynamoDB: table + key/GSI (`Query GSI1 pk=PERSON#…`), conditional writes,
       `TransactWriteItems`, batch limits, Streams feeding a consumer
     - SQL (Postgres, MySQL…): the query or ORM call, transaction boundaries
       (`BEGIN … COMMIT` as a `rect`), locks (`SELECT … FOR UPDATE`), migrations
     - caches (Redis…), object storage (S3, presigned URLs), search indexes
     - external APIs/SaaS: endpoint, auth, idempotency key, rate limits
   - **every async hand-off as its own lane:** domain events, queues (SQS, Kafka,
     RabbitMQ…), job/task runners, scheduled jobs, change streams, outbox tables
     and the consumer that picks them up. Use `-)` (async arrow) and a `Note`
     saying what is carried (an id that gets re-read, or the full payload)
   - **failure paths that change the flow:** validation errors, auth failures,
     conflict/condition failures, retries with backoff, dead-letter queues,
     compensation. Put them in `alt`/`opt` blocks
   - consistency where it matters: what is atomic, what is eventually consistent,
     and what happens if a step runs twice
   Name participants after real symbols (class/function/table/queue), so every
   box maps to a step. Only draw what you verified in the code or infra config
   (serverless.yml, terraform, docker-compose, migrations); mark guesses as such.
   Several triggers or a long async chain → several diagrams, one per flow.
   In Mermaid labels write `#` as `#35;` (`PAYMENT#35;id`): a bare `#` starts an
   entity and cuts the label off.
   Use a `flowchart` for before/after or structure, a `sequenceDiagram` for runtime,
   an `erDiagram` when the slice changes the data model.
4. **Tell it as a story, in acts** (a review: 5–12 steps; a slice or system tour: up to ~25):
   1. *Map*: the diagrams first, each in its own tab of one big editor group
      (`"group": 1`): overview flowchart, the sync request sequence, the async
      chain, the data model. The story says what to look at in each tab.
   2. *Walk the flow*: one step per hop, in runtime order, entry point first.
      Show the diagram of the current part next to the code where it helps.
   3. *Decisions & risks*: behaviour changes, idempotency, failure paths.
   4. *Safety nets*: the tests per hop, test next to the code it guards.
   5. *Ops*: queues/DLQs/alarms/config, generated output, how to verify.
   Each step: one point, 1–4 visible groups (more files as tabs), a review question
   where a human decision is needed, ⚠️ for risks you found. A step title reads
   like a chapter title, not a file name.
5. **Write the story in the user's language**, code names as they are. Short: what changes, why,
   what to check. Facts from the diff only.
6. Put the tour in `wt dir <slug>` as `tour.json`: it shows up in the
   **Walkthroughs** bar on its own (new tours get a badge). `wt tour` also opens
   its window and starts it. Then tell the user in the chat what the steps are. Afterwards read
   `<dir>/tour.notes.json` and turn the notes into fixes, PR comments or
   issue follow-ups (in the project's language rules).

## Tour format (`tour.json`)

```jsonc
{
  "title": "Webhook retries · short title",
  "status": "ready",                       // ready | in-progress | done | merged (icon in the bar)
  "summary": "One paragraph for the bar's tooltip.",
  "updatedAt": "2026-12-07T09:00:00Z",     // bump when you rewrite it: shows as new again
  "current": 4,                             // the step the agent works on: a live window follows it
  "window": "Webhook retries",             // named window (see Mode 1); optional
  "color": "#0f766e",                      // optional, default stable per name
  "folders": ["/abs/wt-backend", "/abs/wt-frontend"],   // window folders; default [root]
  "root": "/abs/wt-backend",               // relative pane paths resolve against this
  "steps": [{
    "id": "request-flow",                   // optional, stable: notes stick to it, `wt step` replaces by it
    "title": "Request flow",
    "act": "1 · The map",                  // groups steps into acts
    "story": "Markdown. ```mermaid blocks render as diagrams. [link](open:src/a.ts#L10-L20) opens code.",
    "layout": { "orientation": 0, "groups": [{ "size": 0.45 }, { "size": 0.55 }] },
    "panes": [                              // pane i → editor group i+1 (depth-first)
      { "diagram": "sequenceDiagram\n  …", "title": "Request flow", "group": 1 },  // or "diagramFile"
      { "diagram": "flowchart LR\n  …", "title": "Overview", "group": 1, "active": true },  // 2nd tab, in front
      { "file": "src/a.ts", "start": 10, "end": 42 },                  // or "ranges": [[10,20],[30,35]]
      { "file": "src/b.ts", "base": "/abs/dir/base/src/b.ts", "baseLabel": "main" }  // diff
    ]
  }]
}
```

Layouts: `orientation` 0 = side by side, 1 = stacked; nest `groups` for grids
(`{orientation:1, groups:[{groups:[{},{}]},{groups:[{},{}]}]}` = 2×2). Default is
one column per pane, or as many columns as the highest `group`. The user steps with ◀ ▶ in the Walkthrough panel, the
status-bar arrows or Ctrl+Alt+←/→, and types a note per step. Notes are keyed by
the step's `id` (else act + title), so they stay on their step when steps are
inserted; in the notes file each has `key`, `index` (null when the step is gone),
`title` and `note`. The tour resumes at the step where they stopped (`lastStep`). The **Walkthroughs**
bar lists every tour in `<tours_dir>/` with status, progress and note
count; clicking a step jumps there. A tour with a `"window"` always plays in its
own window: clicking it elsewhere opens (or focuses) that window with the tour's
`"folders"` and colour, and resumes at the clicked step. **Ctrl+Alt+T** (or the
list icon in the bar) switches to any tour the same way. So keep `"folders"`
complete: when you add a worktree to the slice, add it there too (`wt set <slug>
'folders=[…]'`); the next open puts it in the window.

Build the JSON with a small Python script (escaping Markdown and Mermaid by hand
in shell goes wrong).
