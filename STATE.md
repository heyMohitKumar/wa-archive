# Project checkpoint

Update this file in place. Use IST dates and verified facts. Keep the current checkpoint short. Git history preserves previous versions.

## Current position

**27 Dec 2026, 11:55 IST · Phase 0 handoff. Private Spaces has not started.**

- Ubuntu WSL2, `~/code/wa-archive`, `main`. First source commit `5a4ab925d235ce4ad16b48ddfc72e31cdc1398c5` (26 Dec release, package 1.2.0). No earlier local Git history found. No distinct unreleased application edits. Workflow files, ignores and offline updater `1a8c980` are development-only.
- GCP verified via pinned SSH, tailnet address and metadata instance ID. 44 installed application files and two service units match `~/kit`. Drive `_System_Project`: 51/51 match; zero differences. No deployment, migration or remote staging test in Phase 0. `ssh wa-gcp` worked from this checkout. Azure untouched.
- Previous complete kit: GCP `~/wa-delete-rjvmJfib/before/`. Check deletion jobs before rollback. Older code cannot handle `records`. No new schema work. Prior session: two alias moves, six transcript tasks and six held files; preserve conflicts. See `docs/BASELINE.md` for architecture, prior tests, rejected approaches and constraints.
- Private `heyMohitKumar/wa-archive`, default and only branch `main`, upstream `origin/main`, no tags. Initial workflow `7d83929` matched the fresh GitHub clone, including all 58 files and modes. Approved spec matched byte-for-byte. No push hooks or workflows. Codex CLI 0.180.0 signed in with ChatGPT. Final checkpoint SHA and read-only smoke result belong in the Phase 0 receipt.
- Next action: wait for explicit approval of milestone 1, then review existing migrations and isolated fixtures against A, E and L. No release authorization.

## Current feature

Approved specification in `docs/Private-Spaces-Implementation-Prompt.md`. See its acceptance cases A–L. The following breakdown is a suggested order. A checked milestone needs evidence. The remaining cases continue into integration.

- [x] 0. Reconcile the GCP application, GCP kit and Drive kit. Preserve any local and OpenCode changes. Record a clean source baseline.
- [ ] 1. Implement additive migrations, protected Inbox, archive-only entry operations, direct links and backup compatibility. Start A, E and L.
- [ ] 2. Implement Space UI, inline checklists, Space Info and live updates. Verify F and basic mobile interaction.
- [ ] 3. Implement references, independent files, storage jobs, cleanup and retention. Exercise B, C, D and E with failure injection.
- [ ] 4. Integrate the shared menu, destination picker, batch actions and hashtag routing. Exercise G and K.
- [ ] 5. Integrate unified search, All Pins, per-chat drafts and private chat notes. Exercise H, I and J.
- [ ] 6. Run all acceptance cases A–L, migration and restore rehearsals, regression tests, static asset and installer checks. Prepare the reviewed release candidate.
- [ ] 7. Only under a separate release request, verify the candidate on GCP, release it, verify the service and reconcile both kits.

## Latest evidence

- Working checkout and fresh GitHub clone: `bash -n deploy.sh` and `node --check` on all 32 JS/CJS files passed. Isolated loopback only: `node --test --test-concurrency=1 tests/*.test.js` 50 passed, 0 failed/skipped; `python3 tests/faults.py` 19 PASS, exit 0. HTTP 200 for `/`, `/app.js` (exact bytes) and `/api/status` (empty, socket disabled).
- `python3 -B tools/test_code_update.py -v`: 6 passed, including interrupted apply/rollback, data/session/config/queue preservation and drift rejection. Local CLI replay of the last seven installed changes: 44/44 files matched after apply and rollback. No live service or database rollback tested.
- npm 12 blocked native dependency scripts and refused project-scoped `--allow-scripts`. Built SQLite from matching local Node headers and ran the reviewed hooks explicitly. No application failures observed. See `docs/BASELINE.md` for commands.

## Decisions to preserve

All Spaces work and A–L are pending. Keep private operations separate from WhatsApp. Group saves retain independent copies; direct saves default to references. Allow intentional repeats and prevent replay duplicates. Auto-hide checked items and allow recovery. Keep Chats and Groups drafts browser-local. Preserve unified All Pins and private chat notes. Defer To-Do integration.
