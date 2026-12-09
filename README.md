# Agent Walkthrough

**Your coding agent walks you through the code it wrote, as a story, right in VS Code.**

![A walkthrough of a pull request: a sequence diagram of the flow next to the changed code, with the story of the step below](docs/screenshots/map.png)

## Why

You run several coding agents at once, each in its own git worktree. They write code
faster than you can read it. Then you open the pull request and get a diff: hundreds of
changed lines in alphabetical file order. The two lines that matter look the same as
the forty that only follow a pattern. You rebuild the story yourself: where does the
request come in, which layer does what, and what happens on a retry.

Agent Walkthrough turns that around. The agent already knows what it changed and why.
It writes a **walkthrough**: a short story in steps. Each step opens the right files
side by side, highlights the lines that matter, shows a diff where something changed,
and draws the flow as a Mermaid diagram. You step through it with ◀ ▶.

| Reviewing a pull request diff | A walkthrough |
|---|---|
| Files in alphabetical order | Steps in the order the code runs: entry point first |
| Every changed line looks equally important | The agent puts the focus on the decisions; mechanical changes are shown once ("this ×14, skim the rest") |
| You reconstruct the flow in your head | A sequence diagram of the flow, from trigger to the last side effect, next to the code |
| Only what changed | What changed **and** the unchanged code it depends on |
| Comments go to GitHub | Notes and line comments go straight back to the agent |

It is meant for developers who work with **worktrees and coding agents** and want to
validate the relevant code quickly, without reading every line of every diff.

## What it does

- **Review tours** of a PR, branch or feature slice: acts (the map, walk the flow,
  decisions & risks, tests), diffs against the base, highlighted ranges, diagrams as tabs.
- **Live tours** while the agent builds: its plan becomes the first act, every
  meaningful change becomes a step, and the window follows the step it works on.
  Navigate yourself and following pauses.
- **Talk back**: a note per step and comments on selected lines (`Ctrl+Alt+C`). The
  agent is notified and answers, or rewrites the step.
- **Human-in-the-loop PR review**: you review in VS Code and finish with a verdict. The
  agent turns your remarks into one GitHub review. It is posted only after you
  confirm the exact text in VS Code.
- **One window per worktree**: each tour opens its own named, coloured window with
  the right worktree folders. The **Walkthroughs** bar lists every tour, and
  `Ctrl+Alt+T` switches between them.

![A diff step: the base version next to the branch, with the story below](docs/screenshots/diff.png)

![The Walkthroughs bar, a race-condition diagram, a line comment in the code and a note on the step](docs/screenshots/review.png)

## How it works

```mermaid
sequenceDiagram
  participant You
  participant VS as VS Code + extension
  participant F as tour folder
  participant A as Coding agent
  A->>F: tour.json (steps, panes, diagrams)
  A->>VS: wt tour → opens the window
  VS->>F: polls tour.json, follows "current" while live
  You->>VS: step through, write notes and line comments
  VS->>F: tour.notes.json
  F-->>A: wt wait-notes wakes the agent with what is new
  A->>F: rewrites a step, or jumps you there (wt go)
```

Everything is plain files: `tour.json` (written by the agent) and `tour.notes.json`
(written by VS Code), in `~/.cache/walkthrough/<slug>/`. Nothing goes into your repo.
Any agent that can write a JSON file can drive the extension. The Claude Code plugin
adds the skills that teach Claude how to write good tours, plus the `wt` helper.

## Install

One command, on the machine where you run Claude Code and VS Code:

```bash
curl -fsSL https://raw.githubusercontent.com/MathiasDierickx/agent-walkthrough/main/install.sh | sh
```

It checks the requirements (and says how to install what is missing), installs the
VS Code extension from the [latest release](https://github.com/MathiasDierickx/agent-walkthrough/releases/latest)
after checking its sha256, installs the Claude Code plugin (skills `walkthrough` and
`human-review`, the `wt` helper and an optional hook that turns plans into tours), and
ends with `wt doctor`. Run it again to update.

Agent on a server, VS Code on your laptop? Run it twice: with `sh -s -- --plugin-only`
on the server and `sh -s -- --extension-only` on the laptop, then see
[Agent on another machine](#agent-on-another-machine).

Requirements: VS Code with its `code` command; Claude Code; `python3` (3.8+) and `git`
on the agent's machine; `gh` for PR reviews; `ssh` when VS Code runs on another machine.

<details><summary>Manual install</summary>

- Extension: download the `.vsix` from the latest release, then Extensions view → **⋯** →
  *Install from VSIX…*, or `code --install-extension walkthrough-<version>.vsix`.
- Plugin, inside Claude Code:
  ```
  /plugin marketplace add MathiasDierickx/agent-walkthrough
  /plugin install walkthrough@agent-walkthrough
  ```
- Build the extension from a clone instead (needs Node.js): `skills/walkthrough/wt install`.

</details>

**Updates.** The extension checks the releases once a day and offers a new version itself
(turn that off with `walkthrough.checkForUpdates`). Claude Code does not auto-update
third-party plugins by default: turn it on in `/plugin` → Marketplaces → agent-walkthrough,
or run the installer again.

## Use it

Ask Claude in your own words, or use the plugin's commands (`/walkthrough:walkthrough`
and `/walkthrough:human-review`; without the namespace when you install the skills by hand):

- "walk me through PR #123", or `/walkthrough:walkthrough #123`
- "show me how an order comes in, only the backend", or `/walkthrough:walkthrough slug=order-intake color=teal how does an order come in`
- "I want to watch along while you build this": a live tour
- "I want to review this PR myself", or `/walkthrough:human-review owner/repo#123`
- "I closed the window": Claude reopens the tour with `wt open`, without rebuilding it

Want to see one right away? Clone the repo and run the demo tour (the synthetic
BrewBox project in [`examples/`](examples/)):

```bash
python3 examples/make-demo-tour.py
```

## Agent on another machine

By default VS Code runs on the same machine as the agent. When the agent runs on a
server or a second computer and you work over Remote-SSH, tell `wt` where VS Code
runs. Put this in `~/.config/walkthrough/config.json` on the agent's machine:

```json
{
  "vscode_host": "my-laptop",
  "remote_authority": "ssh-remote+my-server",
  "workspaces_dir": "~/code/.walkthrough"
}
```

| Key | Meaning | Default |
|---|---|---|
| `tours_dir` | where tours live | `~/.cache/walkthrough` |
| `workspaces_dir` | the generated `.code-workspace` files. A folder VS Code already trusts saves you a prompt | `<tours_dir>/.workspaces` |
| `vscode_host` | ssh host on which VS Code runs | empty: this machine |
| `remote_authority` | how that VS Code reaches this machine (Remote-SSH) | empty: local files |
| `code_cli` | the `code` command on the VS Code side | `code`, else the macOS app bundle |
| `plan_hook` | `registered`: only sessions that ran `wt live` publish their plans; `all`: every plan becomes a tour | `registered` |

Every key can also be set as an environment variable (`WT_VSCODE_HOST`, …).

## Housekeeping

`wt ls` lists the tours and `wt clean` removes idle ones: 30 days, or 14 once a tour is
`done`/`merged`. It also removes the worktrees the agent made for the tour with
`wt worktree`, but never one with uncommitted changes, and never a worktree a tour only
shows. Notes are archived first. `wt clean-job install` runs it weekly
(launchd on macOS; elsewhere it prints a cron line).

## Security

- Tours come from your own agent, but a `vscode://` link can come from any web page. The
  extension therefore only opens tours from your configured `walkthrough.toursDir`, or from a
  folder you allow once when a link first points there.
- Tours from the default folder, `~/.cache/walkthrough`, play right away, also in a window
  VS Code does not trust yet; such a window ignores the workspace's walkthrough folder
  settings. The story panel ignores buttons and remote images inside a tour's text.
- A human review is posted only after you confirm the exact draft in VS Code, for the
  exact pull request and commit you reviewed.
- Updates are installed only after you click *Install*, and only when the download
  matches the sha256 checksum GitHub lists for the release asset.

## Releasing

Bump `version` in both `vscode-extension/package.json` and `.claude-plugin/plugin.json`,
commit, then push a tag `v<version>`. CI checks that the three match, builds the `.vsix`
and publishes the release. Installed extensions offer the update within a day; Claude Code
picks up the plugin at its next marketplace update.

## The tour format

See the *Tour format* section of [`skills/walkthrough/SKILL.md`](skills/walkthrough/SKILL.md),
and [`examples/make-demo-tour.py`](examples/make-demo-tour.py) for a complete example.

## License

[MIT](LICENSE)
