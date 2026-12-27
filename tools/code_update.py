"""Offline replacement of existing application files. Never operates services or storage."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile


# Keep this intentionally narrow. New paths or changes to installer inputs need review.
MODULES = """archive-search.js server.js socket-retry.js video-pairs.js live-chat.js
archive-changes.js profile-cache.js inbox.js erase-store.js erasure.js bot-content.js
bot-recovery.js baileys-bot-compat.js direct-alerts.js archive-utils.js archive-storage.js
group-retention.js""".split()
PUBLIC = """index.html app.js conversation.js archive-tools.js sidebar.js desktop-alerts.js
notification-worker.js styles.css manifest.webmanifest favicon.ico icon-32.png icon-192.png
icon-512.png apple-touch-icon.png""".split()
TESTS = """search.test.js bot.test.js inbox.test.js direct-alerts.test.js archive-features.test.js
storage.test.js group-retention.test.js socket-retry.test.js faults.py""".split()
CODE = set(MODULES) | {"public/" + f for f in PUBLIC} | {"tests/" + f for f in TESTS}
CODE.remove("baileys-bot-compat.js")  # changing the postinstall would require rebuilding
FIXED = {"package.json", "package-lock.json", "baileys-bot-compat.js",
         "install/validate-auth.py", "install/validate-db.cjs"}
KIT_ONLY = {"deploy.sh", "services/wa-archiver.service", "services/wa-rclone-media.service"}
INSTALLED = CODE | FIXED
STORE = ".wa-code"


def require(ok, message):
    if not ok:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def directory(path, private=False):
    require(path.is_dir() and path.resolve() == path, f"Invalid directory: {path}")
    if private:
        st = path.stat()
        require(st.st_uid == os.geteuid() and not st.st_mode & 0o077,
                f"Expected a private, application-owned directory: {path}")


def read(path, installed=False):
    st = path.lstat()
    require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and path.resolve() == path
            and 0 < st.st_size <= 4 * 1024 * 1024, f"Unexpected source: {path}")
    if installed:
        require(stat.S_IMODE(st.st_mode) == 0o600 and st.st_uid == os.geteuid()
                and st.st_gid == os.getegid(), f"Unexpected mode or owner: {path}")
    return path.read_bytes()


def inventory(root, installed=False):
    directory(root, private=installed)
    expected = INSTALLED if installed else INSTALLED | KIT_ONLY
    for folder in ("", "public", "tests", "install"):
        directory(root / folder)
        names = {p.name for p in (root / folder).iterdir()}
        allowed = {Path(f).name for f in expected if str(Path(f).parent) == (folder or ".")}
        if not folder:
            allowed |= {"public", "tests", "install"}
            if installed:
                allowed |= {"runtime", "node_modules", STORE}
            else:
                allowed |= {"services", "README.md", "AGENT_PROMPT.md", ".gitignore"}
        elif not installed and folder == "install":
            allowed.add("VERIFICATION.md")
        require(not names - allowed, f"Unexpected entries under {root / folder}")
    if not installed:
        directory(root / "services")
        require({p.name for p in (root / "services").iterdir()} ==
                {Path(k).name for k in KIT_ONLY if k.startswith("services/")}, "Unit set changed")
    return {f: digest(read(root / f, installed)) for f in sorted(expected)}


def sync_dir(path):
    fd = os.open(path, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic(store, dest, data):
    # Temporary bytes always stay in private storage, even for static assets.
    with tempfile.NamedTemporaryFile(dir=store, delete=False) as tmp:
        tmp.write(data)
        tmp.flush()
        os.fsync(tmp.fileno())
    os.replace(tmp.name, dest)
    sync_dir(dest.parent)
    if dest.parent != store:
        sync_dir(store)


def changed(plan):
    old, new = plan
    require(set(old) == set(new) == INSTALLED, "Bad inventory")
    require(all(re.fullmatch("[a-f0-9]{64}", v) for side in plan for v in side.values()),
            "Invalid checksum")
    names = {f for f in INSTALLED if old[f] != new[f]}
    require(names and names <= CODE, "No changes or a dependency/installer change")
    return sorted(names)


def replace_code(app, name, data):
    atomic(app / STORE, app / name, data)


def execute(action, app, before=None, candidate=None, version=None):
    app = Path(app).absolute()
    directory(app, private=True)
    fd = os.open(app, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return locked(action, app, before, candidate, version)
    finally:
        os.close(fd)


def locked(action, app, before, candidate, version):
    require(action in {"preview", "apply", "recover", "rollback"}, "Invalid action")
    store = app / STORE
    if os.path.lexists(store):
        directory(store, private=True)
    pending = store / "pending"
    interrupted = os.path.lexists(pending)
    require(interrupted == (action == "recover"),
            "Pending operation: use recover" if interrupted else "No interrupted operation")
    current = inventory(app, installed=True)
    if action in ("preview", "apply"):
        require(before and candidate, "Supply both reviewed kit directories")
        old, new = inventory(Path(before).absolute()), inventory(Path(candidate).absolute())
        require(all(old[f] == new[f] for f in KIT_ONLY), "Installer or service change")
        plan = [{f: side[f] for f in INSTALLED} for side in (old, new)]
        require(current == plan[0], "Installation differs from reviewed baseline")
        payload = json.dumps(plan, sort_keys=True).encode()
        names = changed(plan)
        if action == "preview":
            return digest(payload), names
        require(version == digest(payload), "Preview ID mismatch")
    else:
        require(version and re.fullmatch("[a-f0-9]{64}", version), "Supply the preview ID")
        if interrupted:
            require(read(pending, True) == version.encode(), "Different pending operation")
        payload = read(store / version / "manifest", True)
        require(digest(payload) == version, "Damaged rollback manifest")
        plan = json.loads(payload)
        names = changed(plan)
        require(current == plan[1] or (interrupted and all(
            current[f] in (plan[0][f], plan[1][f]) for f in INSTALLED)), "Unexpected code drift")

    if app == Path("/opt/wa-archiver"):
        state = subprocess.check_output(
            ["systemctl", "show", "wa-archiver.service", "-p", "ActiveState", "--value"],
            text=True).strip()
        require(state == "inactive", "An authorized operator must stop the writer first")
    store.mkdir(mode=0o700, exist_ok=True)
    directory(store, private=True)
    sync_dir(app)
    backup = store / version
    if action == "apply":
        backup.mkdir(mode=0o700, exist_ok=True)
        directory(backup, private=True)
        sync_dir(store)
        for f in names:
            data = read(app / f, True)
            require(digest(data) == plan[0][f], "Code changed during snapshot")
            atomic(store, backup / plan[0][f], data)
        atomic(store, backup / "manifest", payload)
    directory(backup, private=True)
    target = plan[1 if action == "apply" else 0]
    writes = {}
    for f in names:
        original = read(backup / plan[0][f], True)
        require(digest(original) == plan[0][f], "Invalid rollback bytes")
        data = read(Path(candidate).absolute() / f) if action == "apply" else original
        require(digest(data) == target[f], "Source drift")
        writes[f] = data
    if not interrupted:
        atomic(store, pending, version.encode())
    for f, data in writes.items():
        require(digest(read(app / f, True)) == current[f], "Concurrent edit; keep service stopped")
        if current[f] != target[f]:
            replace_code(app, f, data)
    require(inventory(app, installed=True) == target, "Final verification failed; keep service stopped")
    pending.unlink()
    sync_dir(store)
    return version, names


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["preview", "apply", "rollback", "recover"])
    parser.add_argument("--app", required=True)
    parser.add_argument("--before")
    parser.add_argument("--candidate")
    parser.add_argument("--version")
    try:
        version, paths = execute(**vars(parser.parse_args()))
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        parser.exit(1, f"Stopped: {exc}\n")
    print(version, *paths, sep="\n")
