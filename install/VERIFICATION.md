# Installer rehearsal — 2026-11-21

The deployment target was **not** the running Azure VM or a real GCP instance. Two disposable amd64 systemd containers were booted from Debian 12 (Bookworm) and Ubuntu 24.04 (Noble) root filesystems. Each had a `kamlesh` login with a **different primary group name**, a project path containing a space, a separate network namespace, and its own `/opt`, `/etc` and `/var/lib`. Root invoked the installer via `sudo` from that login.

| Check | Result |
|---|---|
| Debian: `--restore`, then `--fresh` | Restored the expected searchable fixture, then initialized an empty archive. Previous local files were retained separately. Original remote DB/auth hashes did not change during fresh install. |
| Ubuntu: `--fresh`, then `--restore` | Fresh QR-ready state, then the expected linked fixture and message count; old fresh-only files did not carry over. |
| rclone credentials | Bundle import on Debian; existing user config won over a stale bundled config on Ubuntu. Services used the selected remote and config as `kamlesh`. Auth, config and SQLite file modes were `0600` in the restore rehearsal. |
| Node/npm | Node 22.23.5, pinned lockfile, real `npm ci`, Baileys postinstall and application tests. Forced `better-sqlite3` source compilation with packaged headers and one build job also passed in a 1 GiB memory-capped guest, including an FTS5 operation. |
| systemd | Both real services started and were enabled. The HTTP media endpoint and archive status API answered. Unit verification passed on systemd 252 and 255. |
| Before cutover | Misspelled mode, missing source, nonempty fresh destination, missing latest DB or auth even with a baseline present, malformed auth tar, and a valid SQLite file with the wrong schema all failed. Existing service PID and data remained intact. |
| After cutover | A restored test session that returned **QR instead of open** produced a nonzero exit and restored the previous runtime, config, data and running services. |
| Swap | Simulated `swapon` failure on a low-memory machine propagated as exit 42 without adding an `fstab` entry or stopping the service. Real kernel swap activation was not performed on the shared test host. |

**Isolation:** real Node, native SQLite, rclone, HTTP and systemd were used. The guests' `gdrive:` was a local rclone alias. A test-only Node preloader replaced the WhatsApp socket with deterministic QR/open/rejected-session responses; it is not part of the installable runtime. No paired backup was started in either guest. The pinned runtime downloads were separately retrieved and their SHA-256 hashes checked; the guests reused those cached artifacts.

**Production-backup compatibility:** temporary, private copies of the two actual latest Drive backup files passed the shipped auth, SQLite and FTS5 validators. They were deleted after validation. This is not a live re-pairing test: only the future cutover can establish that WhatsApp still accepts the session at that time.

For a future rehearsal, use disposable VMs, synthetic paired credentials and a separate archive root; check both `/api/status` and port 8081 and inject missing/corrupt inputs before testing rollback. Do not point a test writer at the production Drive root. Ubuntu 22.04 and arm64 are installer targets, but were not boot-tested in this rehearsal.
