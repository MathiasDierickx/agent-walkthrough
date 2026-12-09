---
name: human-review
description: Human-in-the-loop code review of a GitHub pull request in VS Code — a cheap model maps the change, you build a review walkthrough (diagrams, diffs per concern, risks to look at), the user reviews it step by step and comments on lines in VS Code, then you turn their remarks into one GitHub review that is posted only after they confirm it in VS Code. Use for "/human-review <PR>", "I want to review this PR myself", "review it with me", "human review", "let me review in VS Code".
---

# Human review in VS Code

The user reviews; you prepare and post. Built on the **walkthrough** skill (read
its SKILL.md for `wt`, the tour format and the diagram rules) and its VS Code
extension, which adds for tours with a `"review"` object:

- **line comments**: select lines → `Ctrl+Alt+C` (or right-click → *Comment on
  selected lines*); on a base copy they land on the old side (LEFT) of the diff
- **Finish review…**: Approve / Request changes / Comment + an overall remark
- **Post review on GitHub**: appears once you put a draft in the tour; it is their
  confirmation, nothing is posted before it

All of it is stored in `tour.notes.json` (`comments`, `verdict`, `confirmed`).
The helpers: `R=<this skill's base directory>/review.py` and
`WT=<this skill's base directory>/../walkthrough/wt`.

## Arguments

`/human-review <PR> [color=…] [focus…]`: PR as URL, `owner/repo#12` or a number in
the current repo. Focus narrows what gets steps ("mostly the migration").
In a multi-repo folder always pass `--repo owner/repo` to `gh`.

## 1. Pin and prepare (cheap)

1. `gh pr view <n> --repo <owner/repo> --json number,title,body,headRefOid,baseRefOid,headRefName,files,author`.
   Pin `headSha`; base = `git merge-base <baseRefOid> <headSha>`.
2. A detached worktree at the head SHA in the local clone (fetch first), so file
   panes show exactly what is reviewed:
   `$WT worktree review-<repo>-<n> <clone> <clone>/.claude/worktrees/review-<n> --detach <headSha>`
   (it is recorded with the tour, so `wt clean` removes it later).
3. `$WT dir review-<repo>-<n>`, then `$WT base <worktree> <base-sha> <dir> <changed files…>`.
   Renamed files: base copy under the old path (`previous_filename`). Deleted
   files: show only the base copy (there is no head file to diff against).
4. `$R lines <owner/repo> <n>` → which lines can carry an inline comment.

## 2. Map the change with a cheap model

Do not read the whole diff with your own model. Agent tool, `subagent_type:
"Explore"`, `model: "haiku"`, brief: the worktree path, base SHA, PR title/body,
the focus. Ask for a map: changes grouped by concern with `file:line` ranges,
mechanical changes (same pattern ×N) apart from real decisions, the flow it
touches (entry → layers → data stores → async), tests added/changed and what
they cover, and **questions a reviewer should ask** (risky spots, missing
tests, behaviour changes, migrations, security, performance). Then read only
the ranges you will show to verify them.

## 3. The review tour

`"review": {"repo": "owner/repo", "number": n, "headSha": "…"}`, `"status": "review"`,
window name `PR #<n> <short title>`, folders = the worktree. Acts, story in the user's language:

1. **The change**: what and why (PR body), scope, what you left out. Diagrams
   as tabs: the flow after the change, and before/after when behaviour changes.
2. **Per concern**: one step per real decision, a diff pane (`base` + `file`)
   with the changed ranges highlighted; one step for each mechanical pattern
   ("this ×14, you can skim the rest").
3. **Tests**: what is covered and what is not.
4. **To look at**: your questions and risks, each pointing at the lines.
   These are prompts for the reviewer, **not** verdicts: you do not decide, they do.
5. **Finish**: how to comment and finish (Ctrl+Alt+C, *Finish review…*).

Start it with `$WT tour <dir>/tour.json` and tell the user in one line it is ready.

## 4. Wait for the reviewer, then draft

`$R wait <tour.json> verdict` with `run_in_background: true`: you are notified
when they finish; don't poll. Its output has their line comments, step notes and
verdict.

Turn them into the draft, **in the project's review language** (English unless
the project or user says otherwise): keep their meaning and tone, do not add findings of your own, do not soften or sharpen.
Step notes without lines go into the body, or onto the step's main range when
they clearly are about it. Write it into the tour (atomically) as
`review.draft = {"id": "d1", "event": <their verdict>, "body": …, "comments": [{path
(repo-relative), line, start_line?, side, body}]}`. Run `$R check <tour.json>`:
comments it reports outside the diff cannot be inline, so move them into the body
yourself (with their `path:line`). On the user's own PR GitHub only allows
`COMMENT`: use that event and say so. Then append a final step **Review draft** that
shows exactly what will be posted (body + each comment with its location, their
original next to the translation when it differs).

The open window picks the change up live; the panel shows *Post review on
GitHub*. Then `$R wait <tour.json> confirmed` in the background. It prints
`confirmed d1`, or `changed` + their new input when they edit comments or the
verdict instead: then make a new draft with a new id and wait again. Their
confirmation stores the exact draft they saw (`confirmedDraft`) and the repo, PR and
head SHA it is for; `post` refuses if any of that differs, so never touch a
confirmed draft.

## 5. Post

Only after the confirmation for this draft id: `$R post <tour.json>`. It posts
one review with all inline comments at the pinned head SHA, exactly as confirmed.
It refuses (and changes nothing on GitHub) when the PR got new commits, when a
comment would not fit the diff, when the verdict is not allowed on the user's own
PR, or when the review was already posted: fix the draft (new id) and ask again.
If the post itself fails, check the PR on GitHub before you retry. Report the
review URL and how many inline comments. Never post on any other signal (not a chat
"ok", not a note).

Leave cleanup to `wt clean`; the tour status becomes `done` after posting.
