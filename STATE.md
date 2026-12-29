# Project checkpoint

Update in place with IST dates and verified facts. Keep the full history in Git.

## Current position

**29 Dec 2026, 18:22 IST · Private Spaces milestone 6 · `feature/private-spaces-m6`**

- **Local candidate** · Verified the milestone 5 base on origin at `6b27cf482cea5e0e0c096299d459f8c9882e0ad2`. The 69-file kit from `5520755949f9e4fd5c44657ec90a01e4760f4a82` adds stricter attachment job validation. The remaining changes are development checks and reports. See [release evidence and plan IDs](docs/RELEASE.md#private-spaces-milestone-6-release-candidate).
- **Checks** · A–L passed locally. Syntax, 71 Node, 25 fault, 32 Chrome, 10 updater and four cross-release checks passed. All 68 interrupted switches recovered. Fixed a viewport timing check and a Saved Files test race that previously blocked restore at 70/71. The delayed read passed three reruns.
- **Local installs** · Ubuntu 24.04 systemd with pinned runtime, local rclone and fake socket. Fresh, direct December upgrade (44 → 62 files), two migrations, reboot, both restores and separate byte recovery passed. A simulated rejected session triggered successful installer rollback. The December file rollback passed before migration. After migration only the tested milestone 5 fallback is qualified. Keep the database and both outboxes together.
- **GCP staging** · Untouched. Next step requires separate approval and verified target, isolation and resource checks. Chrome used emulated touch. Physical devices, live WhatsApp and Drive remain unverified. Stop before milestone 7.
- **Live and mirrored** · No changes to production, Azure, main or either kit. Last Phase 0 evidence only · 44 installed files and both units matched the GCP kit, Drive matched 51/51. Preserve conflicts, held originals and pending cleanup per [baseline](docs/BASELINE.md).

## Decisions to preserve

Keep private operations separate from WhatsApp. Group saves retain independent copies. Direct saves default to references. Allow intentional repeats and prevent replay duplicates. Auto-hide checked items and allow recovery. Keep Chats and Groups drafts browser-local. Preserve unified All Pins and private chat notes. Defer To-Do integration. See `docs/Private-Spaces-Implementation-Prompt.md`.
