"""Local-only fixture rehearsal: python3 -B tools/test_code_update.py -v"""
from pathlib import Path
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import code_update as update


class OfflineUpdate(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.app = self.root / "app"
        self.before = self.root / "baseline"
        self.after = self.root / "candidate"
        self.app.mkdir(mode=0o700)
        for name in update.INSTALLED | update.KIT_ONLY:
            src = self.before / name
            src.parent.mkdir(exist_ok=True, parents=True)
            src.write_bytes(("fixture " + name).encode())
            if name in update.INSTALLED:
                dest = self.app / name
                dest.parent.mkdir(exist_ok=True)
                shutil.copyfile(src, dest)
                dest.chmod(0o600)
        shutil.copytree(self.before, self.after)
        for name in ("server.js", "public/app.js", "tests/inbox.test.js"):
            (self.after / name).write_bytes(b"candidate " + name.encode())
        self.data = self.root / "data"
        self.data.mkdir()
        db = sqlite3.connect(self.data / "archive.sqlite")
        with db:
            db.executescript("""
                CREATE TABLE messages(body);
                INSERT INTO messages VALUES ('fixture');
                CREATE TABLE cleanup(id,stage);
                INSERT INTO cleanup VALUES (1,'records');
            """)
        db.close()
        for name in ("data/auth_info/mock", "data/media_outbox/queued", "config/mock.env",
                     "app/runtime/bin/node", "app/node_modules/test/index.js"):
            p = self.root / name
            p.parent.mkdir(exist_ok=True, parents=True)
            p.write_bytes(b"fixture only")
        self.protected = self.sentinels()
        self.initial = update.inventory(self.app, True)
        self.args = self.app, self.before, self.after
        self.version, self.changes = update.execute("preview", *self.args)

    def sentinels(self):
        return {p: (p.read_bytes(), p.stat().st_ino, p.stat().st_mode)
                for name in ("data", "config", "app/runtime", "app/node_modules")
                for p in (self.root / name).rglob("*") if p.is_file()}

    def tearDown(self):
        self.assertEqual(self.sentinels(), self.protected)

    def test_preview_apply_rollback(self):
        self.assertEqual(self.changes, ["public/app.js", "server.js", "tests/inbox.test.js"])
        self.assertFalse((self.app / update.STORE).exists())
        update.execute("apply", *self.args, self.version)
        for name in self.changes:
            self.assertEqual((self.app / name).read_bytes(), (self.after / name).read_bytes())
        with self.assertRaises(ValueError):
            update.execute("apply", *self.args, self.version)
        update.execute("rollback", self.app, version=self.version)
        self.assertEqual(self.initial, update.inventory(self.app, True))

    def interrupt(self, action):
        code = """
import code_update as u, os, sys
write = u.replace_code
def crash(*args):
    write(*args)
    os._exit(71)
u.replace_code = crash
u.execute(*sys.argv[1:])
"""
        result = subprocess.run([sys.executable, "-B", "-c", code, action, *self.args, self.version],
                                cwd=Path(__file__).resolve().parent, check=False)
        self.assertEqual(result.returncode, 71)
        self.assertTrue((self.app / update.STORE / "pending").is_file())
        with self.assertRaises(ValueError):
            update.execute("apply", *self.args, self.version)
        with self.assertRaises(ValueError):
            update.execute("recover", self.app, version="0" * 64)
        update.execute("recover", self.app, version=self.version)
        self.assertEqual(self.initial, update.inventory(self.app, True))
        self.assertFalse((self.app / update.STORE / "pending").exists())

    def test_interrupted_apply(self):
        self.interrupt("apply")

    def test_interrupted_rollback(self):
        update.execute("apply", *self.args, self.version)
        self.interrupt("rollback")

    def test_changed_plan_and_dependency(self):
        (self.after / "server.js").write_text("unreviewed")
        with self.assertRaises(ValueError):
            update.execute("apply", *self.args, self.version)
        for name in ("package-lock.json", "baileys-bot-compat.js", "deploy.sh",
                     "services/wa-archiver.service", "public/new.js"):
            p = self.after / name
            p.write_text("changed")
            with self.assertRaises(ValueError):
                update.execute("preview", *self.args)
            p.unlink()
            if (self.before / name).exists():
                shutil.copyfile(self.before / name, p)
        self.assertEqual(self.initial, update.inventory(self.app, True))

    def test_symlink_rejected(self):
        dest = self.app / "server.js"
        dest.unlink()
        dest.symlink_to(self.data / "archive.sqlite")
        with self.assertRaises(ValueError):
            update.execute("apply", *self.args, self.version)

    def test_drift_and_damaged_backup(self):
        update.execute("apply", *self.args, self.version)
        path = self.app / "server.js"
        candidate = path.read_bytes()
        path.write_text("unrelated edit")
        with self.assertRaises(ValueError):
            update.execute("rollback", self.app, version=self.version)
        self.assertEqual(path.read_text(), "unrelated edit")
        path.write_bytes(candidate)
        snapshot = self.app / update.STORE / self.version / self.initial["server.js"]
        snapshot.write_text("damaged copy")
        with self.assertRaises(ValueError):
            update.execute("rollback", self.app, version=self.version)
        self.assertEqual(path.read_bytes(), candidate)

    def prepare_upgrade(self):
        for f in update.ADDITIONS:
            (self.app / f).unlink()
            (self.before / f).unlink()
        self.initial = update.inventory(self.app, True)
        self.assertEqual(set(self.initial), update.LEGACY)
        # Stand-ins for the two installer exports. The package rehearsal also
        # exercises the real pinned pair without any substitutions.
        reviewed = {}
        for f in update.TRANSITION:
            (self.after / f).write_bytes(b"new " + f.encode())
            reviewed[f] = tuple(update.digest((kit / f).read_bytes()) for kit in (self.before, self.after))
        with self.assertRaises(ValueError):
            update.execute("preview", *self.args)
        self.enterContext(patch.dict(update.TRANSITION, reviewed))
        self.version, self.changes = update.execute("preview", *self.args)
        self.assertEqual(set(self.changes), update.ADDITIONS |
                         {"public/app.js", "server.js", "tests/inbox.test.js", "install/validate-db.cjs"})

    def test_spaces_install_and_remove_only_verified_additions(self):
        self.prepare_upgrade()
        update.execute("apply", *self.args, self.version)
        self.assertEqual(set(update.inventory(self.app, True)), update.INSTALLED)
        added = self.app / "public/spaces.js"
        original = added.read_bytes()
        added.write_bytes(b"other local change")
        with self.assertRaises(ValueError):
            update.execute("rollback", self.app, version=self.version)
        self.assertEqual(added.read_bytes(), b"other local change")
        added.write_bytes(original)
        update.execute("rollback", self.app, version=self.version)
        self.assertEqual(self.initial, update.inventory(self.app, True))
        self.assertFalse(added.exists())

    def test_spaces_partial_kit_extra_file_and_unsupported_downgrade(self):
        self.prepare_upgrade()
        for f in ("deploy.sh", "install/validate-db.cjs", "services/wa-archiver.service",
                  "package.json", "install/validate-auth.py"):
            path = self.after / f
            original = path.read_bytes()
            path.write_bytes(b"unexpected")
            with self.assertRaises(ValueError):
                update.execute("preview", *self.args)
            path.write_bytes(original)
        extra = self.app / "spaces.js"
        extra.write_bytes(b"preexisting")
        with self.assertRaises(ValueError):
            update.execute("apply", *self.args, self.version)
        self.assertEqual(extra.read_bytes(), b"preexisting")
        extra.unlink()
        missing = self.after / "space-files.js"
        missing.unlink()
        with self.assertRaises(ValueError):
            update.execute("preview", *self.args)
        missing.symlink_to(self.after / "server.js")
        with self.assertRaises(ValueError):
            update.execute("preview", *self.args)
        self.assertEqual(self.initial, update.inventory(self.app, True))
        with self.assertRaises(ValueError):
            update.changed([{f: "0"*64 for f in update.INSTALLED}, self.initial])

    def crash_during_upgrade(self, action):
        self.prepare_upgrade()
        if action == "rollback":
            update.execute("apply", *self.args, self.version)
        replace = update.replace_code

        def interrupt(app, name, data):
            replace(app, name, data)
            if name == "public/search.js":
                raise InterruptedError()

        with patch.object(update, "replace_code", interrupt), self.assertRaises(InterruptedError):
            update.execute(action, *self.args, self.version)
        with self.assertRaises(ValueError):
            update.inventory(self.app, True)
        added = self.app / ("public/search.js" if action == "apply" else "spaces.js")
        original = added.read_bytes()
        added.write_bytes(b"changed during interruption")
        with self.assertRaises(ValueError):
            update.execute("recover", self.app, version=self.version)
        self.assertTrue((self.app / update.STORE / "pending").is_file())
        self.assertEqual(added.read_bytes(), b"changed during interruption")
        added.write_bytes(original)
        update.execute("recover", self.app, version=self.version)
        self.assertEqual(self.initial, update.inventory(self.app, True))
        self.assertFalse((self.app / update.STORE / "pending").exists())

    def test_interrupted_spaces_apply(self):
        self.crash_during_upgrade("apply")

    def test_interrupted_spaces_rollback(self):
        self.crash_during_upgrade("rollback")


if __name__ == "__main__":
    unittest.main()
