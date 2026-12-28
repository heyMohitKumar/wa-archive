# Project checkpoint

Update in place with IST dates and verified facts. Keep the full history in Git.

## Current position

**28 Dec 2026, 18:44 IST · Private Spaces milestone 6 in progress · `feature/private-spaces-m6`**

- Local only. Started clean at `6b27cf482cea5e0e0c096299d459f8c9882e0ad2`, verified against the milestone 5 branch on origin. Reproduced the December 51-file manifest from `5a4ab925d235ce4ad16b48ddfc72e31cdc1398c5`.
- The offline updater now allows the complete reviewed 44 → 62 file transition and pins the installer and validator change. `python3 -B tools/test_code_update.py -v` passed 10/10 including interrupted additions, rollback, drift and recovery. The reviewed Git exporter reproduces the baseline and checks installer lists, HTML and icon links.
- Trial on Ubuntu 24.04 systemd 255 in a disposable local nspawn guest passed the packaged December install and 50 legacy tests. Pinned Node 22.23.5 and rclone 1.76.0, real native build and units, local storage, fake socket and Tailscale, simulated swap.
- Found a snapshot with an asset path mismatched to its ID passed validation. Added journal checks and corruption tests. Focused Node rerun passed 11/11. Initial browser suite passed 31 checks. Expanded mobile run caught a pre-resize measurement. Added a layout wait and extended independent-client and stable-link checks. Final clean verification pending.
- No GCP staging, production, Azure, main or kit changes. Last Phase 0 evidence only · 44 installed files and both units matched the GCP kit, Drive matched 51/51. Preserve outstanding conflicts, held originals and cleanup jobs per `docs/BASELINE.md`.
- Next local step is the disposable installer and updater rehearsal. Preserve both outboxes and the database for rollback. Stop before milestone 7. No release authorized.

## Decisions to preserve

Keep private operations separate from WhatsApp. Group saves retain independent copies. Direct saves default to references. Allow intentional repeats and prevent replay duplicates. Auto-hide checked items and allow recovery. Keep Chats and Groups drafts browser-local. Preserve unified All Pins and private chat notes. Defer To-Do integration. See `docs/Private-Spaces-Implementation-Prompt.md`.
