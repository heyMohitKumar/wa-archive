# Project checkpoint

Update this file in place. Use IST dates and verified facts. Keep the current checkpoint short. Git history preserves previous versions.

## Current position

**27 Dec 2026, 16:45 IST · Private Spaces milestone 3 complete locally. Stop before milestone 4.**

- Local `feature/private-spaces-m3` started from clean `17948b0ae9b4f950a2507f6e05a1558f72888f12`, verified against local and GitHub `origin/feature/private-spaces-m2`. GitHub repository confirmed private. Main remains `de0f1f5`. Commit and push receipt belong in the handoff.
- Implemented references bound to the original conversation, independent snapshots, source holds, archive-only uploads, media browsing, downloads, ZIP and annotation controls. Message saves use the API. Additive `space_sources` and `space_assets` tables track ownership and resumable jobs. Database backups exclude media bytes. Preserve both outboxes. See README for recovery and rollback limits.
- Remote staging and production untouched. No live migration or service checks. Last Phase 0 evidence only: 44 installed files and both service units matched GCP kit. Drive mirror matched 51/51. Neither kit updated. Azure untouched. Preserve outstanding conflicts, held files and deletion jobs per `docs/BASELINE.md`.
- Next safe step requires separate milestone 4 approval. The replacement-only updater cannot install new paths. No merge, rollout or kit publication authorized.

## Current feature

Approved specification in `docs/Private-Spaces-Implementation-Prompt.md`. See its acceptance cases A–L. The following breakdown is a suggested order. A checked milestone needs evidence. The remaining cases continue into integration.

- [x] 0. Reconcile the GCP application, GCP kit and Drive kit. Preserve any local and OpenCode changes. Record a clean source baseline.
- [x] 1. Additive migrations, protected Inbox, archive-only text operations, direct links and backup compatibility. Initial A, E and L evidence in milestone 1.
- [x] 2. Spaces UI, inline checklists, Space Info and live updates. F and mobile emulation verified below.
- [x] 3. Source references, independent files, storage jobs, cleanup and retention. B, C, D and applicable E checks verified below.
- [ ] 4. Integrate the shared menu, destination picker, batch actions and hashtag routing. Exercise G and K.
- [ ] 5. Integrate unified search, All Pins, per-chat drafts and private chat notes. Exercise H, I and J.
- [ ] 6. Run all acceptance cases A–L, migration and restore rehearsals, regression tests, static asset and installer checks. Prepare the reviewed release candidate.
- [ ] 7. Only under a separate release request, verify the candidate on GCP, release it, verify the service and reconcile both kits.

## Latest evidence

- Isolated temporary home, loopback only, synthetic records and files, disabled or fake socket, empty rclone config, local storage and a mock Drive. `node --test --test-concurrency=1 tests/*.test.js` passed 65/65, zero failures, skips, cancellations or TODOs. `python3 tests/faults.py` returned 20 PASS, exit 0. `python3 -B tools/test_code_update.py -v` passed 6/6. `bash -n deploy.sh`, `node --check` on all 39 JS/CJS files and installer manifest comparison passed (51 application files and 2 service units).
- **B and E** passed both expiry and permanent deletion. Three group PDF saves (2+1) shared one asset even with a reference requested. All surviving downloads and three ZIP members matched every byte. Verified move, rename, reload, copy with separate note, unavailable deleted link, partial owner deletion, space deletion and final cleanup.
- **C** passed pending expiry and erasure holds, corrupt source, process kill during upload, restart, replay, retry, ranges, missing or replaced bytes, original recapture, failed entry cleanup and last-owner removal. Mock Drive rejected bad digests, missing or conflicting identities, duplicates and shortcuts. Lost upload and deletion responses recovered without repeating the transfer or deletion.
- **D** passed direct edit, deletion and recreation with the same address and message ID. Only the snapshot retained the original content and PDF. The reference lost its preview and source search terms, showed “Original unavailable” and kept its note. Verified You (Notes) defaults, revocation and legitimate contact merge.
- **A, F and L** regression portions passed. Verified legacy and milestone 1/2 upgrades, restore with and without media, ownership checks, search, Inbox, backup, existing archive flows and zero instrumented WhatsApp actions. `node tools/test_spaces_ui.cjs` returned 9 PASS, exit 0 with two Chrome clients (1280/375 px, 320 px width check), checklists, drop, paste, lost-response retry, filters, viewer, View original, synchronized annotations and live source removal.
- Earlier checks caught a filename SQL helper argument mismatch, a missing month in the recreation fixture and a Chrome profile teardown race. Fixed and reran successfully. A transient chat cleanup deferral in D cleared on retry. No outstanding test failures. G–K, picker and batch integration, full A–L rehearsal, live Drive, physical devices and full installer verification remain deferred.

## Decisions to preserve

Keep private operations separate from WhatsApp. Group saves retain independent copies; direct saves default to references. Allow intentional repeats and prevent replay duplicates. Auto-hide checked items and allow recovery. Keep Chats and Groups drafts browser-local. Preserve unified All Pins and private chat notes. Defer To-Do integration.
