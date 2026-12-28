# Project checkpoint

Update this file in place. Use IST dates and verified facts. Keep the current checkpoint short. Git history preserves previous versions.

## Current position

**28 Dec 2026, 10:57 IST · Private Spaces milestone 4 complete locally. Stop before milestone 5.**

- Local `feature/private-spaces-m4` started from clean `72f23a12bd27d063092d622d7c72efb712ff6742`, verified against local and GitHub `origin/feature/private-spaces-m3`. GitHub repository confirmed private. Main remains `de0f1f5`. Commit and push receipt belong in the handoff.
- Added shared conversation menus, private Save/Copy/Move, ordered batches with per-item retries, selection and hashtag routing from You (Notes). SQLite adds `space_routes`, destination order, hidden tags and batch receipts. Preserve both outboxes. Database backups exclude media bytes.
- Remote staging and production untouched. No live migration or service checks. Last Phase 0 evidence only: 44 installed files and both service units matched GCP kit. Drive mirror matched 51/51. Neither kit updated. Azure untouched. Preserve outstanding conflicts, held files and deletion jobs per `docs/BASELINE.md`.
- Next feature work requires a separate milestone 5 request. The replacement-only updater cannot install new paths. No merge, rollout or kit publication authorized.

## Current feature

Approved specification in `docs/Private-Spaces-Implementation-Prompt.md`. See its acceptance cases A–L. The following breakdown is a suggested order. A checked milestone needs evidence. The remaining cases continue into integration.

- [x] 0. Reconcile the GCP application, GCP kit and Drive kit. Preserve any local and OpenCode changes. Record a clean source baseline.
- [x] 1. Additive migrations, protected Inbox, archive-only text operations, direct links and backup compatibility. Initial A, E and L evidence in milestone 1.
- [x] 2. Spaces UI, inline checklists, Space Info and live updates. F and mobile emulation verified below.
- [x] 3. Source references, independent files, storage jobs, cleanup and retention. B, C, D and applicable E checks verified below.
- [x] 4. Shared menu, destination picker, batch actions and hashtag routing. G and K verified below.
- [ ] 5. Integrate unified search, All Pins, per-chat drafts and private chat notes. Exercise H, I and J.
- [ ] 6. Run all acceptance cases A–L, migration and restore rehearsals, regression tests, static asset and installer checks. Prepare the reviewed release candidate.
- [ ] 7. Only under a separate release request, verify the candidate on GCP, release it, verify the service and reconcile both kits.

## Latest evidence

- Isolated temporary home and data, loopback only, synthetic records and files, disabled or fake socket, empty rclone config and local or mock storage. `node --test --test-concurrency=1 tests/*.test.js` passed 68/68, zero failures, skips, cancellations or TODOs. `python3 tests/faults.py` returned 21 PASS, exit 0. `node tools/test_spaces_ui.cjs` returned 18 PASS, exit 0 with two Chrome clients. `python3 -B tools/test_code_update.py -v` passed 6/6. `bash -n deploy.sh`, `node --check` on 42 JS/CJS files and installer manifest comparison passed (54 application files and 2 service units).
- **G passed.** Verified unique settings including archived collisions, Hindi normalization, case, multiple and repeated leading tags, prefixes, unknown tags, URLs, quotes, forwarded text, false identities and caption-only media. Verified original content, hidden tags, downloaded bytes, edits, archive/restore, mapping changes, offline delivery, alias replay, history, reconnect, backup/restart and deleted-entry suppression. Manual repeats created fresh entries.
- **K passed.** At 1280, 375 and 320 px, including a 320×360 short viewport, exercised desktop menus, touch sheets, right-click, long-press, double-click, keyboard, Back, focus, stable scroll, WhatsApp eligibility and confirmations. Verified empty picker, ordering, search, archived choices, cancellation without writes, inline creation, note and copy setting, single-destination Move with stable link after reload, batch Copy/Delete and downloads. Forced a partial group save to two spaces and retried. Source order, original PDF bytes and successful entries survived. Verified lost-response retry and retry after server restart.
- **Regression portions of A–F and L passed.** Includes milestone 3 upgrade, damaged batch backup rejection, source retention, cleanup, checklists and live updates. Private Save/Copy/Move produced zero instrumented WhatsApp calls and zero browser sends or forwards. Simulated deletion conflicts and a transient cleanup deferral in D passed their retry checks.
- Fixed a generated filename exposing a routed tag to search, timestamp selection blocking Reply, touch release activating a sheet button, and stale Space Info on immediate reopen. Corrected browser fixtures for Enter, filenames and phone navigation. Final reruns passed. No outstanding test failures. H–J, full A–L rehearsal, physical devices, live WhatsApp/Drive and full installation remain unverified here.

## Decisions to preserve

Keep private operations separate from WhatsApp. Group saves retain independent copies; direct saves default to references. Allow intentional repeats and prevent replay duplicates. Auto-hide checked items and allow recovery. Keep Chats and Groups drafts browser-local. Preserve unified All Pins and private chat notes. Defer To-Do integration.
