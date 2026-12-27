# Project checkpoint

Update this file in place. Use IST dates and verified facts. Keep the current checkpoint short. Git history preserves previous versions.

## Current position

**27 Dec 2026, 12:17 IST · Private Spaces milestone 1 complete locally. Stop before milestone 2.**

- Local branch `feature/private-spaces-m1` started from clean `de0f1f5fd1260f7dbf7869732da36318ecf524be`, verified against main, origin/main and GitHub HEAD. Application baseline `5a4ab925d235ce4ad16b48ddfc72e31cdc1398c5` (26 Dec, 1.2.0). Only workflow changes between those commits.
- Added transactional SQLite tables for spaces, text entries and operation retries, protected Inbox, versioned private writes, paged history, read-only stable links, snapshot validation and installer lists. See README for API and recovery. Private GitHub repository confirmed. Feature commit and push receipt belong in the handoff.
- Staging and production untouched. No live migration or service checks. Last Phase 0 evidence only: 44 installed files and both service units matched GCP kit. Drive mirror matched 51/51. Neither kit updated. Azure untouched. Preserve outstanding conflicts, held files and deletion jobs per `docs/BASELINE.md`.
- Next safe step requires milestone 2 approval. Integrate the Spaces UI, checklists, Space Info and live updates then. The replacement-only updater cannot install this candidate's new files and validator. No release authorization.

## Current feature

Approved specification in `docs/Private-Spaces-Implementation-Prompt.md`. See its acceptance cases A–L. The following breakdown is a suggested order. A checked milestone needs evidence. The remaining cases continue into integration.

- [x] 0. Reconcile the GCP application, GCP kit and Drive kit. Preserve any local and OpenCode changes. Record a clean source baseline.
- [x] 1. Additive migrations, protected Inbox, archive-only text operations, direct links and backup compatibility. A, E and L evidence below.
- [ ] 2. Implement Space UI, inline checklists, Space Info and live updates. Verify F and basic mobile interaction.
- [ ] 3. Implement references, independent files, storage jobs, cleanup and retention. Exercise B, C, D and E with failure injection.
- [ ] 4. Integrate the shared menu, destination picker, batch actions and hashtag routing. Exercise G and K.
- [ ] 5. Integrate unified search, All Pins, per-chat drafts and private chat notes. Exercise H, I and J.
- [ ] 6. Run all acceptance cases A–L, migration and restore rehearsals, regression tests, static asset and installer checks. Prepare the reviewed release candidate.
- [ ] 7. Only under a separate release request, verify the candidate on GCP, release it, verify the service and reconcile both kits.

## Latest evidence

- Temporary home, isolated loopback namespace, synthetic data, disabled socket or mock, local rclone and empty config. Initial sandbox loopback setup denied before tests. Approved namespace rerun succeeded. No test failures.
- `node --test --test-concurrency=1 tests/spaces.test.js` 3/3. Final `node --test --test-concurrency=1 tests/*.test.js` 53 passed, 0 failed, skipped or cancelled. `python3 tests/faults.py` 20 PASS, exit 0. `python3 -B tools/test_code_update.py -v` 6/6. `bash -n deploy.sh` and `node --check` on all 34 JS/CJS files passed.
- A: fresh and legacy fixtures, repeat migration, restart, verified local backup, restored snapshot, one protected Inbox, original messages and both search indexes. Invalid Inbox and orphaned ownership rejected. Temporary installer file sets (44 baseline, 46 candidate) booted through baseline → candidate → baseline → candidate with data preserved.
- E: move, rename, copy, independent edit and deletion passed. Temporary headless Chrome rehearsal at 1280 and 375 px verified reload, highlight, 25 neighbors each side and copy. Deleted target unavailable and legacy app loaded.
- L: disconnected text operations, zero outbound WhatsApp calls in instrumented fixture, legacy regressions including chat/group, media, ZIP, backup and retention. Checklists, chat notes and full UI remain pending. No physical device or full installer rehearsal.

## Decisions to preserve

Keep private operations separate from WhatsApp. Group saves retain independent copies; direct saves default to references. Allow intentional repeats and prevent replay duplicates. Auto-hide checked items and allow recovery. Keep Chats and Groups drafts browser-local. Preserve unified All Pins and private chat notes. Defer To-Do integration.
