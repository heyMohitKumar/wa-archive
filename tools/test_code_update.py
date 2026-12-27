"""Local-only fixture rehearsal: python3 -B tools/test_code_update.py -v"""
from pathlib import Path
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest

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


if __name__ == "__main__":
    unittest.main()
