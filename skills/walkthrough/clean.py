#!/usr/bin/env python3
"""Clean up old walkthroughs in ~/.cache/walkthrough.

    clean.py [--yes] [--days N] [--done-days N]

A tour folder goes when nothing changed in it (tour.json, notes) for --days (default 30),
or --done-days (default 14) when its status is done/merged. Its notes are kept in
.archive/<slug>-<date>.notes.json. Only folders with a valid tour.json are touched.
The worktrees `wt worktree` made for the tour (recorded in <slug>/.worktrees) go with it,
via `git worktree remove` and only when they are still a linked worktree of that repo
(never --force: a worktree with changes stays and is reported). Worktrees a tour merely
shows are never removed. Without --yes it only prints what it would do.
"""
import argparse, json, os, shutil, subprocess, sys, time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from config import CFG, TOURS  # noqa: E402
ARCHIVE = os.path.join(TOURS, ".archive")
SESSIONS = os.path.join(TOURS, ".sessions")
WINDOWS = CFG["workspaces_dir"]
DONE = {"done", "merged"}


def last_activity(d):
    times = [os.path.getmtime(os.path.join(d, n)) for n in ("tour.json", "tour.notes.json") if os.path.exists(os.path.join(d, n))]
    return max(times) if times else os.path.getmtime(d)


def git(path, *args):
    r = subprocess.run(["git", "-C", path, *args], capture_output=True, text=True)
    return r.stdout.strip() if r.returncode == 0 else None


def is_linked_worktree(path):
    """A linked worktree (not a main checkout) that its repository still lists."""
    common = git(path, "rev-parse", "--path-format=absolute", "--git-common-dir")
    own = git(path, "rev-parse", "--path-format=absolute", "--git-dir")
    if not common or not own or os.path.realpath(common) == os.path.realpath(own):
        return False
    listed = git(path, "worktree", "list", "--porcelain") or ""
    paths = {os.path.realpath(l[len("worktree "):]) for l in listed.splitlines() if l.startswith("worktree ")}
    return os.path.realpath(path) in paths


def owned_worktrees(d):
    try:
        with open(os.path.join(d, ".worktrees")) as f:
            return [l.strip() for l in f if l.strip()]
    except OSError:
        return []


def remove_worktree(path, dry):
    if not os.path.exists(path):
        return f"  worktree already gone: {path}"
    if not is_linked_worktree(path):
        return f"  ! not a linked git worktree, kept: {path}"
    dirty = subprocess.run(["git", "-C", path, "status", "--porcelain"], capture_output=True, text=True).stdout.strip()
    if dirty:
        return f"  ! worktree has changes, kept: {path}"
    if dry:
        return f"  would remove worktree {path}"
    r = subprocess.run(["git", "-C", path, "worktree", "remove", path], capture_output=True, text=True)
    return f"  removed worktree {path}" if r.returncode == 0 else f"  ! could not remove {path}: {r.stderr.strip()}"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--yes", action="store_true", help="really delete")
    ap.add_argument("--days", type=int, default=30)
    ap.add_argument("--done-days", type=int, default=14)
    a = ap.parse_args()
    if not os.path.isdir(TOURS):
        return
    now, kept, gone = time.time(), 0, 0
    for slug in sorted(os.listdir(TOURS)):
        d = os.path.join(TOURS, slug)
        if slug.startswith(".") or not os.path.isdir(d):
            continue
        try:
            with open(os.path.join(d, "tour.json")) as f:
                tour = json.load(f)
            if not isinstance(tour, dict):
                raise ValueError("not a tour")
        except (OSError, ValueError):
            print(f"! {slug}: no valid tour.json, left alone")
            continue
        age = (now - last_activity(d)) / 86400
        limit = a.done_days if tour.get("status") in DONE else a.days
        if age < limit:
            kept += 1
            continue
        gone += 1
        print(f"{'would delete' if not a.yes else 'delete'} {slug}  ({tour.get('status') or 'no status'}, {age:.0f} days idle)")
        results = [remove_worktree(wt, not a.yes) for wt in owned_worktrees(d)]
        for line in results:
            print(line)
        if a.yes and any(line.startswith("  !") for line in results):
            print(f"  ! {slug} kept: a worktree could not be removed")   # keep the record, retry next time
            continue
        notes = os.path.join(d, "tour.notes.json")
        if a.yes:
            if os.path.exists(notes):
                os.makedirs(ARCHIVE, exist_ok=True)
                shutil.copy2(notes, os.path.join(ARCHIVE, f"{slug}-{time.strftime('%Y%m%d')}.notes.json"))
            shutil.rmtree(d)
            ws = os.path.join(WINDOWS, f"{slug}.code-workspace")
            if os.path.exists(ws):
                os.remove(ws)
    # leftovers: session registrations and window files of tours that no longer exist
    # (or of plain `wt window` windows) that nobody touched for --days
    stale = []
    for folder, ext in ((SESSIONS, ""), (WINDOWS, ".code-workspace")):
        for n in os.listdir(folder) if os.path.isdir(folder) else []:
            f = os.path.join(folder, n)
            slug = n[:-len(ext)] if ext and n.endswith(ext) else None
            if ext and (slug is None or os.path.isdir(os.path.join(TOURS, slug))):
                continue   # a window of a tour that still exists goes with the tour
            if (now - os.path.getmtime(f)) / 86400 >= a.days:
                stale.append(f)
    for f in stale:
        print(f"{'would delete' if not a.yes else 'delete'} {f}")
        if a.yes:
            os.remove(f)
    print(f"{gone} {'deleted' if a.yes else 'to delete'}, {kept} kept" + (f", {len(stale)} leftover files" if stale else "")
          + ("" if a.yes or not (gone or stale) else "  (run with --yes)"))


if __name__ == "__main__":
    sys.exit(main())
