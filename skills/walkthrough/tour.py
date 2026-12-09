#!/usr/bin/env python3
"""Small, atomic edits to a live tour, so an agent never re-emits the whole tour.json.

    tour.py step <slug|tour.json> [step.json|-] [--at N] [--keep-current]
        upsert one step (JSON object): a step whose "id" already exists is replaced in
        place, else it is appended (or inserted at index N). It becomes "current" and a
        tour that is planning/ready goes "in-progress", unless --keep-current.
    tour.py set <slug|tour.json> key=value…
        top-level fields, e.g. status=ready current=4 'title=Webhook retries'. Values are
        parsed as JSON when they can be (numbers, lists, null), else taken as text.

    tour.py go <slug|tour.json> <step index|id>
        print the step's index (for `wt go`); on a live tour also make it "current",
        else the next live update would pull the user back to the old one.
    tour.py wait-notes <slug|tour.json> [--hours H]
        block until the user adds or changes a note, line comment or verdict in VS Code
        (run it in the background), then print only what is new. It waits until they
        stopped typing for a few seconds. What was reported is remembered in
        .notes-seen.json next to the tour, so nothing is missed between two waits.

step, set and go bump updatedAt, hold a lock on the tour while they change it and
write atomically (temp file + rename): the VS Code window picks the change up within
two seconds.
"""
import json, os, sys, time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from config import locked, tour_path, write_json  # noqa: E402
LIVE = {"planning", "plan", "in-progress", "wip", "live"}


path_of = tour_path


def load(p):
    try:
        with open(p) as f:
            return json.load(f)
    except FileNotFoundError:
        os.makedirs(os.path.dirname(p), exist_ok=True)
        return {"title": os.path.basename(os.path.dirname(p)), "status": "in-progress", "steps": []}


def save(p, tour):
    tour["updatedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    write_json(p, tour)


def step(args):
    keep = "--keep-current" in args
    args = [a for a in args if a != "--keep-current"]
    at = None
    if "--at" in args:
        i = args.index("--at")
        at = int(args[i + 1])
        del args[i:i + 2]
    ref, src = args[0], (args[1] if len(args) > 1 else "-")
    new = json.load(sys.stdin if src == "-" else open(src))
    if not isinstance(new, dict) or not new.get("title"):
        sys.exit("a step is a JSON object with at least a title")
    p = path_of(ref)
    with locked(p):
        print(upsert(p, new, at, keep))


def upsert(p, new, at, keep):
    tour = load(p)
    steps = tour.setdefault("steps", [])
    hit = next((i for i, s in enumerate(steps) if new.get("id") and s.get("id") == new["id"]), None)
    if hit is not None:
        steps[hit] = new
        index = hit
    elif at is not None:
        index = max(0, min(at, len(steps)))
        steps.insert(index, new)
        cur = tour.get("current")
        if isinstance(cur, int) and cur >= index:   # an insert before it shifts it
            tour["current"] = cur + 1
    else:
        steps.append(new)
        index = len(steps) - 1
    if not keep:
        tour["current"] = index
        if tour.get("status") in (None, "planning", "plan", "ready"):
            tour["status"] = "in-progress"
    save(p, tour)
    return index


def set_fields(args):
    p = path_of(args[0])
    with locked(p):
        tour = load(p)
        for kv in args[1:]:
            k, _, v = kv.partition("=")
            try:
                tour[k] = json.loads(v)
            except ValueError:
                tour[k] = v
        save(p, tour)
    print(", ".join(f"{a.partition('=')[0]}" for a in args[1:]))


def go(ref, which):
    p = path_of(ref)
    if not os.path.exists(p):
        sys.exit(f"no tour at {p}")
    with locked(p):
        return go_locked(p, which)


def go_locked(p, which):
    tour = load(p)
    steps = tour.get("steps", [])
    if which.isdigit() and int(which) < len(steps):
        n = int(which)
    else:
        n = next((i for i, s in enumerate(steps) if which in (s.get("id"), s.get("title"))), None)
        if n is None:
            sys.exit(f"no step {which!r} (0..{len(steps) - 1}, or a step id/title)")
    if tour.get("status") in LIVE and tour.get("current") != n:
        tour["current"] = n
        save(p, tour)
    print(n)


def his_input(notes_path):
    try:
        with open(notes_path) as f:
            n = json.load(f)
    except (OSError, ValueError):
        return {}
    items = {}
    for s in n.get("steps", []):
        if (s.get("note") or "").strip():
            items["note:" + str(s.get("key") or s.get("index"))] = {"kind": "note", "step": s.get("index"), "title": s.get("title"), "text": s["note"]}
    for c in n.get("comments", []):
        items["comment:" + c["id"]] = {"kind": "comment", **c}
    if n.get("verdict"):
        items["verdict"] = {"kind": "verdict", **n["verdict"]}
    return items


def wait_notes(ref, hours=12.0):
    tour_path = path_of(ref)
    notes_path = tour_path[:-len(".json")] + ".notes.json"
    seen_path = os.path.join(os.path.dirname(tour_path), ".notes-seen.json")
    try:
        with open(seen_path) as f:
            seen = json.load(f)
    except (OSError, ValueError):
        seen = his_input(notes_path)   # first wait: only what comes from now on
    deadline = time.time() + hours * 3600
    while time.time() < deadline:
        now = his_input(notes_path)
        if now != seen:
            time.sleep(4)               # let them finish the sentence
            if his_input(notes_path) != now:
                continue
            with open(seen_path, "w") as f:
                json.dump(now, f, ensure_ascii=False)
            print(json.dumps({"new_or_changed": [v for k, v in now.items() if seen.get(k) != v],
                              "removed": [seen[k] for k in seen if k not in now]}, ensure_ascii=False, indent=2))
            return
        time.sleep(2)
    with open(seen_path, "w") as f:
        json.dump(seen, f, ensure_ascii=False)
    sys.exit(f"no new notes in {hours}h")


def main():
    a = sys.argv[1:]
    if len(a) == 3 and a[0] == "go":
        return go(a[1], a[2])
    if len(a) >= 2 and a[0] == "wait-notes":
        return wait_notes(a[1], float(a[a.index("--hours") + 1]) if "--hours" in a else 12.0)
    if len(a) >= 2 and a[0] == "step":
        return step(a[1:])
    if len(a) >= 3 and a[0] == "set":
        return set_fields(a[1:])
    sys.exit(__doc__)


if __name__ == "__main__":
    main()
