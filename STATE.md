# Project checkpoint

Update this file in place. Use IST dates and verified facts. Keep the current checkpoint short. Git history preserves previous versions.

## Current position

**27 Dec 2026, 12:43 IST · Private Spaces milestone 2 complete locally. Stop before milestone 3.**

- Local `feature/private-spaces-m2` started from clean `0597587011793ead1100c25dc9d5bb452f5a93b2`, verified against local and GitHub `origin/feature/private-spaces-m1`. Private repository confirmed. Main remains `de0f1f5`. Commit and push receipt belong in the handoff.
- Implemented desktop and mobile Spaces, Space Info, text entry actions, interactive checklists, in-space search and live refresh on changes and reconnect. Additive SQLite migration stores ordered item IDs and checked state plus the optional unique Space Info hashtag. No routing yet. New public assets are listed in the installer. See README for API, limits and recovery.
- Remote staging and production untouched. No live migration or service checks. Last Phase 0 evidence only: 44 installed files and both service units matched GCP kit. Drive mirror matched 51/51. Neither kit updated. Azure untouched. Preserve outstanding conflicts, held files and deletion jobs per `docs/BASELINE.md`.
- Next safe step requires separate milestone 3 approval. The replacement-only updater cannot install new paths. No merge, rollout or kit publication authorized.

## Current feature

Approved specification in `docs/Private-Spaces-Implementation-Prompt.md`. See its acceptance cases A–L. The following breakdown is a suggested order. A checked milestone needs evidence. The remaining cases continue into integration.

- [x] 0. Reconcile the GCP application, GCP kit and Drive kit. Preserve any local and OpenCode changes. Record a clean source baseline.
- [x] 1. Additive migrations, protected Inbox, archive-only text operations, direct links and backup compatibility. Initial A, E and L evidence in milestone 1.
- [x] 2. Spaces UI, inline checklists, Space Info and live updates. F and mobile emulation verified below.
- [ ] 3. Implement references, independent files, storage jobs, cleanup and retention. Exercise B, C, D and E with failure injection.
- [ ] 4. Integrate the shared menu, destination picker, batch actions and hashtag routing. Exercise G and K.
- [ ] 5. Integrate unified search, All Pins, per-chat drafts and private chat notes. Exercise H, I and J.
- [ ] 6. Run all acceptance cases A–L, migration and restore rehearsals, regression tests, static asset and installer checks. Prepare the reviewed release candidate.
- [ ] 7. Only under a separate release request, verify the candidate on GCP, release it, verify the service and reconcile both kits.

## Latest evidence

- Temporary home, loopback-only namespace, synthetic data, disabled or fake socket and local rclone with empty config. `node --test --test-concurrency=1 tests/*.test.js` 55 passed, 0 failed/skipped/cancelled. `python3 tests/faults.py` 20 PASS, exit 0 including checklist backup and zero instrumented WhatsApp calls. `python3 -B tools/test_code_update.py -v` 6/6. `bash -n deploy.sh` and `node --check` on all 36 JS/CJS files passed.
- F: `node tools/test_spaces_ui.cjs` 6 PASS, exit 0. Two Chrome clients at 1280 and 375 px verified CRLF paste, IME Enter, edit, reorder, removal, touch, automatic hiding, all completed, expand, uncheck in order, reload, collapsed-item search, cancel, bidirectional sync, rejected write recovery and missed changes through server restart. Zero browser exceptions or WhatsApp actions.
- Further local Chrome rehearsal passed with 46-file milestone 1 and 48-file milestone 2 installer manifests, synthetic upgrade, Space Info, pin filter, archive/restore, Back, legacy navigation, keyboard focus and scroll restoration. Reviewed light and dark layouts and checked widths 320, 375, 820 and 1280. One harness run clicked Inbox before loading. Rerun passed after waiting for the row. Corrected a missing plus glyph and verified Hindi rendering using a local test font.
- A/E/L regression portions passed. Full integration including retained attachments, picker, routing, unified search, drafts and chat notes remains deferred. No physical device or full system installer rehearsal.

## Decisions to preserve

Keep private operations separate from WhatsApp. Group saves retain independent copies; direct saves default to references. Allow intentional repeats and prevent replay duplicates. Auto-hide checked items and allow recovery. Keep Chats and Groups drafts browser-local. Preserve unified All Pins and private chat notes. Defer To-Do integration.
