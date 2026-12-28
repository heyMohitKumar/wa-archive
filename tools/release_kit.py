"""Export only the reviewed release paths from one Git commit into a new directory."""
import argparse
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import re
import subprocess

from code_update import INSTALLED, KIT_ONLY, LEGACY, digest, inventory, require

BASELINE = "5a4ab925d235ce4ad16b48ddfc72e31cdc1398c5"
BASELINE_HASH = "a162e9b98baee973fb548b71f6c93c5d5eaa1bdf2295a23486f9ba0d5685ef9e"
DOCS = {".gitignore", "README.md", "AGENT_PROMPT.md", "install/VERIFICATION.md"}


class Page(HTMLParser):
    def __init__(self):
        super().__init__()
        self.ids = set()
        self.assets = set()

    def handle_starttag(self, tag, attrs):
        for key, value in attrs:
            if key == "id":
                require(value and value not in self.ids, "Empty or duplicate HTML id")
                self.ids.add(value)
            if (key == "src" or (tag == "link" and key == "href")) and value and value.startswith("/"):
                self.assets.add("public" + value)


def verify_kit(root, expected):
    files = inventory(root)
    require(set(files) == expected | KIT_ONLY, "Unexpected kit inventory")
    script = (root / "deploy.sh").read_text()
    listed = {"package.json", "package-lock.json", "tests/faults.py",
              "install/validate-auth.py", "install/validate-db.cjs"}
    for name, prefix in (("modules", ""), ("public", "public/"), ("tests", "tests/"), ("units", "services/")):
        match = re.search(r"^" + name + r"=\(([\w. -]+)\)$", script, re.MULTILINE)
        require(match, "Review installer list " + name)
        for item in match[1].split():
            require(prefix + item not in listed, "Repeated installer item")
            listed.add(prefix + item)
    require(listed == files.keys() - {"deploy.sh"}, "Installer list mismatch")
    page = Page()
    page.feed((root / "public/index.html").read_text())
    manifest = json.loads((root / "public/manifest.webmanifest").read_text())
    page.assets.update("public" + icon["src"] for icon in manifest["icons"])
    require(page.assets <= expected, "Missing static asset")
    return len(page.ids)


def export(commit, root):
    def git(*args):
        return subprocess.check_output(["git", *args], cwd=Path(__file__).resolve().parents[1])

    require(re.fullmatch("[0-9a-f]{40}", commit), "Use a full commit ID")
    require(git("cat-file", "-t", commit).strip() == b"commit", "Expected a commit")
    expected = LEGACY if commit == BASELINE else INSTALLED
    sources = expected | KIT_ONLY | DOCS
    # A new module, static file, service or test must be reviewed explicitly.
    tree = {}
    for row in git("ls-tree", "-rz", commit).split(b"\0"):
        if row:
            meta, path = row.decode().split("\t", 1)
            tree[path] = meta.split()
    release = {p for p in tree if p.startswith(("public/", "tests/", "services/", "install/"))
               or "/" not in p and p.endswith(".js")}
    require(release <= sources <= tree.keys(), "Review missing or additional release paths")
    root.mkdir(mode=0o700)
    manifest = []
    for name in sorted(sources):
        mode, kind, sha = tree[name]
        executable = name == "deploy.sh"
        require(kind == "blob" and mode == ("100755" if executable else "100644"), "Bad mode for " + name)
        data = git("cat-file", "blob", sha)
        dest = root / name
        dest.parent.mkdir(mode=0o700, exist_ok=True)
        with dest.open("xb") as output:
            output.write(data)
        dest.chmod(0o700 if executable else 0o600)
        require(dest.read_bytes() == data, "Export mismatch for " + name)
        manifest.append(f"{digest(data)}  {name}\n")
    checksum = digest("".join(manifest).encode())
    if commit == BASELINE:
        require(checksum == BASELINE_HASH, "December baseline manifest mismatch")
    ids = verify_kit(root.absolute(), expected)
    print(f"{commit}  {len(sources)} kit files, {len(expected)} installed, 2 units, {ids} HTML IDs")
    print(f"Manifest SHA-256  {checksum}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("commit")
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    try:
        export(args.commit, args.directory)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        parser.exit(1, f"Stopped: {error}\n")
