#!/usr/bin/env python3
"""Settings shared by wt and the helper scripts.

Read from $WT_CONFIG, else ~/.config/walkthrough/config.json; every key can also be
set as an environment variable (WT_<KEY in capitals>). All keys are optional:

    tours_dir         where tours live                       default ~/.cache/walkthrough
    workspaces_dir    the generated .code-workspace files    default <tours_dir>/.workspaces
    vscode_host       ssh host on which VS Code runs, when   default "" (VS Code runs here)
                      the agent runs on another machine
    remote_authority  how that VS Code reaches this machine  default "" (local files),
                      e.g. "ssh-remote+my-server" (Remote-SSH)
    code_cli          the `code` command on the VS Code side default `code` on PATH, else the
                                                             macOS app bundle's CLI
    plan_hook         which plans (ExitPlanMode) become tours default "registered": only sessions
                                                             that ran `wt live`; "all": every plan

    config.py get <key>     print one value (for wt)
    config.py show          print all values and where they come from
"""
import contextlib, fcntl, json, os, re, shutil, sys, tempfile

EXTENSION_ID = "agent-walkthrough.walkthrough"
MAC_CODE = "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"
KEYS = ("tours_dir", "workspaces_dir", "vscode_host", "remote_authority", "code_cli", "plan_hook")


def config_path():
    return os.environ.get("WT_CONFIG") or os.path.expanduser("~/.config/walkthrough/config.json")


def load():
    try:
        with open(config_path()) as f:
            raw = json.load(f)
    except FileNotFoundError:
        raw = {}
    except ValueError as e:
        sys.exit(f"invalid JSON in {config_path()}: {e}")
    cfg, source = {}, {}
    for k in KEYS:
        env = os.environ.get("WT_" + k.upper())
        if env is not None:
            cfg[k], source[k] = env, "env"
        elif raw.get(k) not in (None, ""):
            cfg[k], source[k] = str(raw[k]), "config"
        else:
            cfg[k], source[k] = "", "default"
    cfg["tours_dir"] = os.path.expanduser(cfg["tours_dir"] or "~/.cache/walkthrough")
    cfg["workspaces_dir"] = os.path.expanduser(cfg["workspaces_dir"] or os.path.join(cfg["tours_dir"], ".workspaces"))
    cfg["plan_hook"] = cfg["plan_hook"] or "registered"
    if not cfg["code_cli"]:
        if cfg["vscode_host"]:
            cfg["code_cli"] = "code"   # resolved on that host by wt (falls back to the macOS bundle there)
        else:
            cfg["code_cli"] = shutil.which("code") or (MAC_CODE if os.path.exists(MAC_CODE) else "code")
    return cfg, source


CFG, SOURCE = load()
TOURS = CFG["tours_dir"]
SLUG = re.compile(r"^[a-z0-9][a-z0-9._-]{0,79}$")


def check_slug(slug):
    """A tour's slug is one plain folder name under tours_dir: no paths, no dots in front."""
    if not SLUG.match(slug or "") or ".." in slug:
        sys.exit(f"invalid slug {slug!r}: use lowercase letters, digits, '.', '_' and '-'")
    return slug


def tour_path(ref):
    """<slug> → <tours_dir>/<slug>/tour.json; an explicit path to a .json file is taken as given."""
    if ref.endswith(".json"):
        return os.path.abspath(os.path.expanduser(ref))
    return os.path.join(TOURS, check_slug(ref), "tour.json")


@contextlib.contextmanager
def locked(path):
    """Serialize read-modify-write of one file across processes (agent, hook, helpers)."""
    path = os.path.abspath(path)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path + ".lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)


def write_json(path, obj):
    """Atomic: a unique temp file next to it, then rename. Viewers never read half a file."""
    path = os.path.abspath(path)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".tmp-", suffix=".json")
    try:
        with os.fdopen(fd, "w") as f:
            json.dump(obj, f, indent=2, ensure_ascii=False)
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise


def main():
    a = sys.argv[1:]
    if len(a) == 2 and a[0] == "get":
        print(EXTENSION_ID if a[1] == "extension_id" else CFG[a[1]])
    elif a == ["show"]:
        print(f"config file: {config_path()}{'' if os.path.exists(config_path()) else ' (not present: defaults)'}")
        for k in KEYS:
            print(f"  {k:17} {CFG[k] or '-':50} ({SOURCE[k]})")
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main()
