# Project checkpoint

Update this file in place. Use IST dates and verified facts. Keep the current checkpoint short. Git history preserves previous versions.

## Current position

**28 Dec 2026, 16:19 IST · Private Spaces milestone 5 · `feature/private-spaces-m5`**

- Local implementation and isolated verification complete. Started clean from verified `origin/feature/private-spaces-m4` at `2a8f29ed6e8859a880a2993df02433f624448a54`. Publication scope is the milestone 5 branch only. Main unchanged.
- Unified search and All Pins share filters, typed cursors, original navigation and the private picker. Drafts use versioned browser storage by archive, account and chat incarnation. Files stay in tab memory. Private notes sync through SQLite and metadata-only events. Verified merges retain both notes.
- Additive migration adds `chat_notes`, `chat_transitions`, archive identity and indexes for pins, entries, checklist items, snapshots and original filenames. Allow space and time for initial indexing. Database backups include private notes and exclude browser drafts and attachment bytes. See `README.md` for recovery.
- Remote staging, production, Azure and both release kits untouched. Last Phase 0 evidence only · 44 installed files and both service units matched the GCP kit. Drive mirror matched 51/51. Preserve outstanding conflicts, held originals and cleanup jobs per `docs/BASELINE.md`.

## Milestone 5 evidence

Temporary home and data, loopback-only network, synthetic fixtures, disabled or fake socket, local or mocked rclone and empty config. Node 22.23.2, Python 3.12.3 and Chrome 158. Commands below exited 0.

| Check | Result |
|---|---|
| `node --test --test-concurrency=1 tests/*.test.js` | 71 passed, 0 failed, skipped, cancelled or TODO |
| `python3 tests/faults.py` | 25 PASS including injected storage, reconnect and backup failures |
| `node tools/test_spaces_ui.cjs` | 31 PASS, two browser targets, zero browser exceptions or actual outbound WhatsApp actions |
| `python3 -B tools/test_code_update.py -v` | 6/6 passed |
| `bash -n deploy.sh`, `node --check` | Passed shell syntax and 50 JS/CJS files |
| Installer lists and HTML | Exact match for 62 files and 2 units, all local asset links present, 310 unique IDs |

- **H passed.** Switched chats, groups, Spaces, Vault and search with selection, quote, files and unread badge intact. Verified reload, reattachment notice, missing reply, discard, object URL cleanup, failed, uncertain and partial sends, late confirmations with newer text, quote or file edits, two-tab conflicts, quota failure and recovery, offline merge and recreated-chat isolation. Send responses were simulated in the browser.
- **I passed.** Two clients added, edited, reloaded and deleted a multiline note. Stale edits were blocked. Tested rename, archive, real merge code on fixtures, permanent chat deletion, backup and exclusion from search, previews, events, notifications, WhatsApp and transcripts.
- **J passed.** All scopes, filters, ties in both directions, cursor deletion, edits, moves, Hindi, long filename suffixes, annotations, hidden checklist items, next/previous across pages and return scroll. Verified shared pin state, paired videos, mixed file ZIP and private Save/Copy. Group expiry and deletion removed the original pin while the independently pinned PDF stayed byte-identical.
- H–J exercised at 1280×800 and 320×568. Existing A–G, K and L regression portions passed, including a milestone 4 database upgrade, restart and backup validation. Prior milestone details are in Git.
- **Resolved during development.** A focused J and B/E run passed 3/4 before correcting a hardcoded fixture filename and preserving extensions on long download names. Rerun passed 4/4. Corrected a note reload assertion to expect read mode and fixed fixture teardown to await the deletion queue. Expected cleanup deferrals recovered under retry. No unresolved test failures.

## Next steps

- [x] Milestones 0–4 · source baseline, Inbox and entries, responsive Spaces, checklists, storage, actions and routing.
- [x] Milestone 5 · unified search, All Pins, drafts and private chat notes.
- [ ] Stop before milestone 6. The full A–L integration and installation, migration and restore rehearsals remain separate. Physical phones, production-sized data and live WhatsApp or Drive were not tested. The replacement-only updater cannot install new paths.
- [ ] Milestone 7 requires separate release approval. No merge, deployment or kit update authorized. Preserve the database and both outboxes before rollback. Use a compatible build and one writer.

## Decisions to preserve

Keep private operations separate from WhatsApp. Group saves retain independent copies. Direct saves default to references. Allow intentional repeats and prevent replay duplicates. Auto-hide checked items and allow recovery. Keep Chats and Groups drafts browser-local. Preserve unified All Pins and private chat notes. Defer To-Do integration. See `docs/Private-Spaces-Implementation-Prompt.md` for the approved specification.
