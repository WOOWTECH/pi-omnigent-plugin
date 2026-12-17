"""Cases for tests/test_native_guard_behaviour.py. Not a unittest module: run it with the Python of an
Omnigent 0.23.0 install, as `python -I native_guard_behaviour_cases.py MODULE_FILE stock|guard`.

Loads MODULE_FILE as omnigent.native.native_bridge_common (the rest of omnigent is the real, installed
0.23.0) and runs every case in a private data directory. Prints one line per case and exits 1 when a case
does not match the rule expected for the given kind:

  stock  Omnigent 0.23.0 as released: a maintenance sweep removes a bridge folder whose owner is gone,
         or that has no marker, after the retention period, together with the user's attachment cache.
  guard  The plugin's overlay: a sweep removes a folder only when it holds nothing but owner.pid and
         empty directories; it never follows a link and never removes an attachment cache.
"""
import importlib.util
import os
import shutil
import sys
import tempfile
from pathlib import Path

module_file, kind = sys.argv[1], sys.argv[2]
if kind not in ("stock", "guard"):
    sys.exit("kind must be stock or guard")
work = Path(tempfile.mkdtemp(prefix="guard23-"))
try:
    os.environ["OMNIGENT_DATA_DIR"] = str(work / "data")
    (work / "data").mkdir()
    spec = importlib.util.spec_from_file_location("omnigent.native.native_bridge_common", module_file)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["omnigent.native.native_bridge_common"] = mod
    spec.loader.exec_module(mod)
    from omnigent.inner.native_attachments import attachment_cache_dir
    from omnigent.inner.terminal import _process_alive

    DEAD = 4194303
    assert not _process_alive(DEAD)
    root = work / "data" / "codex-native"
    root.mkdir()

    def bridge(name, *, pid=None, files=(), dirs=(), marker_text=None):
        d = root / name
        d.mkdir()
        if pid is not None or marker_text is not None:
            (d / "owner.pid").write_text(marker_text if marker_text is not None else str(pid))
        for rel in dirs:
            (d / rel).mkdir(parents=True, exist_ok=True)
        for rel, body in files:
            (d / rel).parent.mkdir(parents=True, exist_ok=True)
            (d / rel).write_text(body)
        cache = attachment_cache_dir(d)
        cache.mkdir(parents=True)
        (cache / "photo.png").write_text("user upload")
        return d, cache

    cases = {
        # name: (builder kwargs, prune predicate, stock keeps?, guard keeps?)
        "dead owner, conversation data":   (dict(pid=DEAD, files=[("rollout.jsonl", "{}")]),  True, False, True),
        "dead owner, only empty folders":  (dict(pid=DEAD, dirs=["a/b"]),                       True, False, False),
        "dead owner, data, too recent":    (dict(pid=DEAD, files=[("rollout.jsonl", "{}")]),  False, True, True),
        "no marker, conversation data":    (dict(files=[("history/1.json", "{}")]),           True, False, True),
        "no marker, empty":                (dict(),                                             True, False, False),
        "no marker, empty, no policy":     (dict(),                                             None, True, True),
        "dead owner, no policy, data":     (dict(pid=DEAD, files=[("x.txt", "1")]),            None, False, True),
        "live owner, data":                (dict(pid=os.getpid(), files=[("x.txt", "1")]),    True, True, True),
        "unreadable marker, empty":        (dict(marker_text="not a pid"),                      True, True, True),
        "dead owner, empty dead letter":   (dict(pid=DEAD, files=[("dead_letter.json", "")]),  True, False, True),
    }
    fail = 0
    for i, (name, (kw, pred, stock_keeps, guard_keeps)) in enumerate(cases.items()):
        d, cache = bridge(f"s{i:02d}", **kw)
        should = None if pred is None else (lambda _p, v=pred: v)
        mod.prune_orphaned_dirs(root, should_prune=should)
        kept, cache_kept = d.exists(), cache.exists()
        want = stock_keeps if kind == "stock" else guard_keeps
        want_cache = (stock_keeps if kind == "stock" else True)
        ok = kept == want and cache_kept == want_cache
        fail += not ok
        print(f"{'ok  ' if ok else 'FAIL'} {name:34} folder {'kept' if kept else 'removed'}, upload {'kept' if cache_kept else 'removed'}")

    # A symlinked bridge root is never followed by the guard (stock follows it and removes what it points at).
    target = work / "elsewhere"
    target.mkdir()
    (target / "s99").mkdir()
    (target / "s99" / "owner.pid").write_text(str(DEAD))
    link_root = work / "data" / "pi-native"
    link_root.symlink_to(target, target_is_directory=True)
    mod.prune_orphaned_dirs(link_root, should_prune=lambda _p: True)
    linked_kept = (target / "s99").exists()
    want = kind == "guard"
    fail += linked_kept != want
    print(f"{'ok  ' if linked_kept == want else 'FAIL'} {'bridge root is a symlink':34} target {'kept' if linked_kept else 'removed'}")
    sys.exit(1 if fail else 0)
finally:
    shutil.rmtree(work, ignore_errors=True)
