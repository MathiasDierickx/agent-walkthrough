#!/usr/bin/env python3
"""Helper for the human-review skill: diff line maps, waiting for the human, posting.

    review.py lines <owner/repo> <number>     JSON {path: {"RIGHT": [lines], "LEFT": [lines]}} commentable in the PR diff
    review.py wait <tour.json> verdict|confirmed   block until the human finished / confirmed in VS Code (run in background;
                                              confirmed also returns "changed" when the reviewer edits comments or verdict)
    review.py check <tour.json>               validate review.draft against the diff; print what would move to the body
    review.py post <tour.json>                post review.draft as ONE GitHub review, only if the human confirmed exactly
                                              this draft for this repo, PR and head commit, and the PR has no newer commits

The tour's "review" object: {"repo": "owner/repo", "number": 12, "headSha": "…", "draft": {...}, "posted": url}.
draft = {"id": "d1", "event": "APPROVE|REQUEST_CHANGES|COMMENT", "body": "…",
         "comments": [{"path": "src/x.ts", "line": 42, "start_line": 40, "side": "RIGHT", "body": "…"}]}
The notes file next to the tour holds what the human did: comments, verdict, confirmed (= draft id).
"""
import json, os, re, subprocess, sys, time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "walkthrough"))
from config import locked, write_json  # noqa: E402


def gh(*args, stdin=None):
    r = subprocess.run(["gh", *args], input=stdin, capture_output=True, text=True)
    return r.returncode, r.stdout, r.stderr


def load(path):
    with open(path) as f:
        return json.load(f)


def notes_of(tour_path):
    try:
        return load(tour_path[:-len(".json")] + ".notes.json")
    except (OSError, ValueError):
        return {}


def commentable(repo, number):
    """Lines GitHub accepts a review comment on: inside a diff hunk, per side."""
    # one compact object per line: --paginate concatenates pages, and patches contain "]["
    code, out, err = gh("api", "--paginate", f"repos/{repo}/pulls/{number}/files",
                        "--jq", ".[] | {filename, patch}")
    if code:
        sys.exit(err)
    files = [json.loads(l) for l in out.splitlines() if l.strip()]
    result = {}
    for f in files:
        sides = {"RIGHT": [], "LEFT": []}
        old = new = 0
        for line in (f.get("patch") or "").split("\n"):
            m = re.match(r"@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@", line)
            if m:
                old, new = int(m.group(1)), int(m.group(2))
                continue
            if line.startswith("+"):
                sides["RIGHT"].append(new); new += 1
            elif line.startswith("-"):
                sides["LEFT"].append(old); old += 1
            elif line.startswith("\\"):
                continue
            else:
                sides["RIGHT"].append(new); sides["LEFT"].append(old); new += 1; old += 1
        result[f["filename"]] = sides
    return result


def check(tour_path, quiet=False):
    tour = load(tour_path)
    r = tour.get("review") or sys.exit("tour has no review")
    draft = r.get("draft") or sys.exit("review has no draft")
    lines = commentable(r["repo"], r["number"])
    ok, moved = [], []
    for c in draft.get("comments", []):
        allowed = set(lines.get(c["path"], {}).get(c.get("side", "RIGHT"), []))
        start = c.get("start_line")
        if c["line"] in allowed and (start is None or start in allowed):
            ok.append(c)
        else:
            moved.append(c)
    if not quiet:
        print(json.dumps({"inline": len(ok), "to_body": [f"{c['path']}:{c['line']} {c['body'][:60]}" for c in moved]}, indent=2))
    return tour, r, draft, ok, moved


def post(tour_path):
    with locked(tour_path):          # one post at a time per tour
        post_locked(tour_path)


def post_locked(tour_path):
    notes = notes_of(tour_path)
    tour, r, draft, ok, moved = check(tour_path, quiet=True)
    if r.get("posted"):
        sys.exit(f"already posted: {r['posted']}")
    if notes.get("confirmed") != draft["id"]:
        sys.exit(f"not confirmed: the human confirmed {notes.get('confirmed')!r}, the draft is {draft['id']!r}")
    if notes.get("confirmedDraft") != draft:   # what the reviewer saw in VS Code is exactly what gets posted
        sys.exit("not confirmed: the draft changed after the human confirmed it; make a new draft id")
    target = {"repo": r["repo"], "number": r["number"], "headSha": r["headSha"]}
    if notes.get("confirmedTarget") != target:
        sys.exit("not confirmed: the human confirmed this draft for another PR or commit; make a new draft id")
    if moved:   # GitHub rejects comments outside the diff; the human must see where they end up
        sys.exit("comments outside the diff: " + "; ".join(f"{c['path']}:{c['line']}" for c in moved)
                 + ". Move them into the draft body (new draft id) and ask for confirmation again.")
    code, out, err = gh("api", f"repos/{r['repo']}/pulls/{r['number']}", "--jq", "[.head.sha, .user.login] | @tsv")
    if code:
        sys.exit(err)
    head, author = out.strip().split("\t")
    if head != r["headSha"]:
        sys.exit(f"the PR has new commits ({head[:12]}, reviewed {r['headSha'][:12]}): rebuild the review on the new head")
    code, me, err = gh("api", "user", "--jq", ".login")
    if not code and me.strip() == author and draft["event"] != "COMMENT":
        sys.exit("this is the user's own PR: GitHub only allows COMMENT. Make a COMMENT draft (new id) and ask for confirmation again.")

    def inline(c):
        side = c.get("side", "RIGHT")
        out = {"path": c["path"], "line": c["line"], "side": side, "body": c["body"]}
        if c.get("start_line") and c["start_line"] < c["line"]:   # GitHub rejects start_line >= line
            out.update(start_line=c["start_line"], start_side=side)
        return out
    payload = {"commit_id": r["headSha"], "event": draft["event"], "body": draft.get("body", ""), "comments": [inline(c) for c in ok]}
    tour["review"]["posting"] = draft["id"]   # an unclear failure below: check GitHub before a retry
    write_json(tour_path, tour)
    code, out, err = gh("api", "-X", "POST", f"repos/{r['repo']}/pulls/{r['number']}/reviews", "--input", "-", stdin=json.dumps(payload))
    if code:
        sys.exit(err + "\nNothing confirmed as posted: check the PR on GitHub before you retry.")
    url = json.loads(out).get("html_url")
    tour["review"]["posted"] = url
    tour["status"] = "done"
    write_json(tour_path, tour)
    print(json.dumps({"posted": url, "event": payload["event"], "inline": len(ok)}))


def what_he_did(n):
    return {"verdict": n.get("verdict"), "comments": n.get("comments", []), "stepNotes": n.get("steps", [])}


def wait(tour_path, key, hours=24):
    """verdict: until the reviewer finished. confirmed: until they confirmed this draft, or
    changed their comments/verdict meanwhile (then it prints "changed" + their input: redraft)."""
    want = (load(tour_path).get("review") or {}).get("draft", {}).get("id")
    seen = json.dumps(what_he_did(notes_of(tour_path)), sort_keys=True)
    deadline = time.time() + hours * 3600
    while time.time() < deadline:
        n = notes_of(tour_path)
        if key == "verdict" and n.get("verdict"):
            return print(json.dumps(what_he_did(n), ensure_ascii=False, indent=2))
        if key == "confirmed":
            if n.get("confirmed") and n["confirmed"] == want:
                return print("confirmed", want)
            if n and json.dumps(what_he_did(n), sort_keys=True) != seen and n.get("verdict"):
                return print("changed\n" + json.dumps(what_he_did(n), ensure_ascii=False, indent=2))
        time.sleep(4)
    sys.exit(f"timed out after {hours}h waiting for {key}")


def main():
    a = sys.argv[1:]
    if len(a) >= 3 and a[0] == "lines":
        print(json.dumps(commentable(a[1], a[2])))
    elif len(a) == 3 and a[0] == "wait":
        wait(a[1], a[2])
    elif len(a) == 2 and a[0] == "check":
        check(a[1])
    elif len(a) == 2 and a[0] == "post":
        post(a[1])
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main()
