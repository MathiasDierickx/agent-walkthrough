#!/usr/bin/env python3
"""Turn an agent's plan (markdown) into the "0 · Plan" act of a live tour.

    plan.py <slug> <plan.md|->  [--root DIR] [--title T]   write/update ~/.cache/walkthrough/<slug>/tour.json
    plan.py --hook                                        PreToolUse hook on ExitPlanMode (JSON on stdin)

Every `## ` section of the plan becomes a step; its ```mermaid blocks become diagram
tabs and `path/to/file.ext:12-30` references to existing files become file panes.
The text before the first section is the opening step, with every diagram as tabs.
Steps outside the plan act (added later while the agent works) are kept, so the
plan can be revised without losing the rest of the tour.

The hook publishes each plan of a session to the tour that session registered
(`wt live`); with plan_hook="all" in the config, other sessions' plans go to
plan-<first heading>. It never blocks the tool call.
"""
import json, os, re, subprocess, sys, time

BUILDING = {"in-progress", "wip", "live"}   # already building: a revised plan does not reset that

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from config import CFG, TOURS, check_slug, locked, write_json  # noqa: E402
SESSIONS = os.path.join(TOURS, ".sessions")
HERE = os.path.dirname(os.path.abspath(__file__))
ACT = "0 · Plan"
FENCE = re.compile(r"```mermaid[^\n]*\n(.*?)```", re.S)
REF = re.compile(r"`?((?:[\w.@-]+/)*[\w.@-]+\.[A-Za-z0-9]+):(\d+)(?:-(\d+))?`?")


def slugify(s):
    return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")[:48] or "plan"


def sections(md):
    """[(title, body)]: the intro, then each ## section (### stays inside its section)."""
    parts = re.split(r"(?m)^##\s+(.+)$", md)
    intro = parts[0]
    title = re.search(r"(?m)^#\s+(.+)$", intro)
    out = [(title.group(1).strip() if title else "The plan", re.sub(r"(?m)^#\s+.+$", "", intro, count=1).strip())]
    out += [(parts[i].strip(), parts[i + 1].strip()) for i in range(1, len(parts), 2)]
    return out


def file_panes(body, root):
    panes, seen = [], set()
    for m in REF.finditer(body):
        rel, start, end = m.group(1), int(m.group(2)), int(m.group(3) or m.group(2))
        path = rel if rel.startswith("/") else os.path.join(root or "", rel)
        if path in seen or not os.path.isfile(path):
            continue
        seen.add(path)
        panes.append({"file": path, "start": start, "end": max(end, start), "group": 2})
        if len(panes) == 3:
            break
    return panes


def diagram_title(src, n):
    first = src.strip().split("\n", 1)[0].split()[0] if src.strip() else "diagram"
    return {"sequenceDiagram": "Sequence", "flowchart": "Flow", "graph": "Flow", "erDiagram": "Data",
            "stateDiagram-v2": "States", "classDiagram": "Classes"}.get(first, "Diagram") + (f" {n}" if n > 1 else "")


def plan_steps(md, root):
    secs = sections(md)
    all_diagrams = [d for _, body in secs for d in FENCE.findall(body)]
    steps = []
    for i, (title, body) in enumerate(secs):
        diagrams = all_diagrams if i == 0 and not FENCE.findall(body) and all_diagrams else FENCE.findall(body)
        story = FENCE.sub("*(see the diagram tab)*", body).strip() or "_(empty)_"
        panes = [{"diagram": d, "title": diagram_title(d, n + 1), "group": 1, **({"active": True} if n == 0 else {})}
                 for n, d in enumerate(diagrams)]
        files = file_panes(body, root)
        if not panes:
            for f in files:
                f["group"] = 1 if f is files[0] else 2
        panes += files
        groups = max([p["group"] for p in panes] or [1])
        step = {"act": ACT, "title": title, "story": story, "panes": panes}
        if groups == 2:
            step["layout"] = {"orientation": 0, "groups": [{"size": 0.55}, {"size": 0.45}]}
        steps.append(step)
    return secs[0][0], steps


def write(slug, md, root=None, title=None, status="planning"):
    d = os.path.join(TOURS, check_slug(slug))
    os.makedirs(d, exist_ok=True)
    path = os.path.join(d, "tour.json")
    with locked(path):
        return write_locked(path, md, root, title, status)


def write_locked(path, md, root, title, status):
    try:
        with open(path) as f:
            tour = json.load(f)
    except (OSError, ValueError):
        tour = {}
    plan_title, steps = plan_steps(md, root or tour.get("root"))
    old = tour.get("steps", [])
    rest = [s for s in old if s.get("act") != ACT]
    cur = tour.get("current")
    # keep "current" on the same build step when the plan act grows or shrinks; else the plan
    was = old[cur] if isinstance(cur, int) and 0 <= cur < len(old) and old[cur].get("act") != ACT else None
    tour.update({
        "title": title or tour.get("title") or plan_title,
        # a new plan means new work: a tour that was ready/done goes live again
        "status": tour["status"] if tour.get("status") in BUILDING else status,
        "summary": tour.get("summary") or f"Plan: {plan_title}",
        "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "steps": steps + rest,
        "current": len(steps) + rest.index(was) if was is not None and tour.get("status") in BUILDING else 0,
    })
    if root and not tour.get("root"):
        tour["root"] = root
        tour.setdefault("folders", [root])
    tour.setdefault("window", tour["title"][:40])
    write_json(path, tour)   # atomic: the live viewers never read half a file
    return path


def hook():
    try:
        ev = json.load(sys.stdin)
        plan = (ev.get("tool_input") or {}).get("plan")
        if not plan:
            return
        sid = ev.get("session_id", "")
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", sid):
            return
        reg = os.path.join(SESSIONS, sid)              # written by `wt live`: this session is watched
        auto = os.path.join(SESSIONS, sid + ".auto")   # plan_hook=all: only remembers the tour's slug
        registered = os.path.exists(reg)
        slug = None
        if registered:
            with open(reg) as f:
                slug = f.read().strip()
        elif CFG["plan_hook"] != "all":      # default: only sessions that asked for it (`wt live`)
            return
        elif os.path.exists(auto):
            with open(auto) as f:
                slug = f.read().strip()
        if not slug:
            slug = "plan-" + slugify(sections(plan)[0][0])
            os.makedirs(SESSIONS, exist_ok=True)
            with open(auto, "w") as f:      # the next plan of this session revises the same tour
                f.write(slug)
        path = write(slug, plan, root=ev.get("cwd"))
        if registered:                       # this session asked to be watched: open/refresh its window
            subprocess.Popen([os.path.join(HERE, "wt"), "tour", path], stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL, start_new_session=True)
        else:                                # otherwise it only shows up in the bar and the viewer
            subprocess.Popen([os.path.join(HERE, "wt"), "refresh"], stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL, start_new_session=True)
    except Exception as e:                   # a hook must never get in the way of the plan
        print(f"walkthrough plan hook: {e}", file=sys.stderr)


def main():
    a = sys.argv[1:]
    if a[:1] == ["--hook"]:
        return hook()
    if len(a) < 2:
        sys.exit(__doc__)
    slug, src = a[0], a[1]
    opt = dict(zip(a[2::2], a[3::2]))
    md = sys.stdin.read() if src == "-" else open(src).read()
    print(write(slug, md, root=opt.get("--root") or os.getcwd(), title=opt.get("--title")))


if __name__ == "__main__":
    main()
