# Project checkpoint

Update in place with IST dates and verified facts. Keep the full history in Git.

## Current position

**29 Dec 2026, 17:59 IST · Private Spaces milestone 6 in progress · `feature/private-spaces-m6`**

- Local only. Started clean at `6b27cf482cea5e0e0c096299d459f8c9882e0ad2`, verified against the milestone 5 branch on origin. Reproduced the December 51-file manifest from `5a4ab925d235ce4ad16b48ddfc72e31cdc1398c5`.
- The offline updater now allows the complete reviewed 44 → 62 file transition and pins the installer and validator change. `python3 -B tools/test_code_update.py -v` passed 10/10 including interrupted additions, rollback, drift and recovery. The reviewed Git exporter reproduces the baseline and checks installer lists, HTML and icon links.
- Trial on Ubuntu 24.04 systemd 255 in a disposable local nspawn guest passed the packaged December install and 50 legacy tests. Pinned Node 22.23.5 and rclone 1.76.0, real native build and units, local storage, fake socket and Tailscale, simulated swap.
- Release payload `c3a26fad65f47d06e1424a3b52c9f3a7ce378195` checks asset paths, identities and retry metadata before backup and restore. Fixed a mobile test that measured before layout settled. Reran syntax, 71 Node, 25 fault, 31 Chrome and 10 updater checks successfully. Chrome used desktop and emulated touch viewports, two tabs and another browser context. Local rclone, mocked identities and no linked WhatsApp.
- Added `tools/test_upgrade.cjs` to reproduce the direct December upgrade, restart, compatible milestone 5 fallback, return, both database snapshot formats and recovery of a separately held upload. All three groups passed. Extended browser checks for note metadata and outgoing actions passed 11/11 with `--privacy-only`.
- Resumed at `47628e6c0198b027ff3504d9526c0a9221f1ebf4` and rechecked origin. The first packaged fresh install, direct upgrade, milestone 5 fallback and December restore passed. The candidate restore stopped before cutover at case J (70/71 Node). Reproduced with delayed PDF reads. Moved the Saved Files assertion after capture and verified pending and staged states separately. Three delayed runs and focused C/J passed.
- No GCP staging, production, Azure, main or kit changes. Last Phase 0 evidence only · 44 installed files and both units matched the GCP kit, Drive matched 51/51. Preserve outstanding conflicts, held originals and cleanup jobs per `docs/BASELINE.md`.
- Next, repeat all package paths and the full suite on the new test bytes, then finish the report. Preserve both outboxes and the database for rollback. Stop before milestone 7. No release authorized.

## Decisions to preserve

Keep private operations separate from WhatsApp. Group saves retain independent copies. Direct saves default to references. Allow intentional repeats and prevent replay duplicates. Auto-hide checked items and allow recovery. Keep Chats and Groups drafts browser-local. Preserve unified All Pins and private chat notes. Defer To-Do integration. See `docs/Private-Spaces-Implementation-Prompt.md`.
