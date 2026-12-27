# WhatsApp Archive Vault — working agreements

## At the start of a task

1. Read `STATE.md`. Check the actual checkout with `git status --short --branch`, recent commits, staged and unstaged changes. If no repository or history exists yet, report that and follow the baseline task. Preserve unrelated edits.
2. Read the relevant parts of `README.md`, the current specification and tests. Verify the implementation before trusting a handoff. After context compaction or interruption, reread `STATE.md` and repeat the Git checks above before continuing. Verify remote state before retrying a push.
3. Match the current request to its scope. Discussion, baseline audit, local development, remote testing and production release have different effects. A procedure in this repository is not permission to perform it. Treat the existing `AGENT_PROMPT.md` as a future cutover reference only.
4. For Private Spaces use `docs/Private-Spaces-Implementation-Prompt.md`. A milestone request narrows the work for that session. Never infer approval of a later release from a passed test.

## Development

- Use the agreed WSL Git checkout for changes. Keep the existing small Node.js, SQLite, plain browser UI and rclone architecture. Target the documented 1 GB host. Preserve desktop, mobile and existing archive behaviour.
- Work in `~/code/wa-archive` on Ubuntu WSL2. See `docs/BASELINE.md` for build instructions, operational history and performance constraints. Keep working documents and `tools/` out of release exports. Review every staged path; never add an entire export.
- Keep product names generic and features user-configurable. Task management is deferred. Preserve intentional repeat saves, automatic checklist hiding and independently retained group attachments.
- Use a temporary data directory, isolated mock storage or local rclone target, a non-production config and synthetic fixtures. `WA_SKIP_SOCKET=1` alone does not isolate background storage work. Check `tests/faults.py` and `tests/search.test.js` for patterns.
- Run relevant checks per change. For a release, include `node --test --test-concurrency=1 tests/*.test.js`, `python3 tests/faults.py` with its prerequisites, `bash -n deploy.sh` and UI checks. Maintain the explicit file lists in `deploy.sh`. Report blocked tests honestly.
- Keep auth sessions, rclone configuration, environment files, databases, media, archives, pairing codes, private logs and credentials out of Git, prompts, exported source and test data. Use a reviewed file list. Do not stage a raw Drive export.

## Remote boundaries

- Use the approved SSH identity and verified GCP target. The documented GCP and Azure hostnames can match. Check the GCP tailnet IP against an independently known value. GCP is the sole intended live WhatsApp writer. Leave Azure stopped and untouched.
- Do not edit live files as a development workspace. Use isolated remote staging only when in scope. Verify the existing service account and permissions before remote work. Do not alter tailnet policy or credentials as part of normal development.
- The existing README designates Drive `_System_Project` as the release kit. Preserve that process. Before and after a release follow `docs/RELEASE.md`. No blanket sync, removal of unknown files or second running writer.
- Never use `deploy.sh --fresh` or `--restore` for routine application updates. They are installer and recovery operations. Keep runtime data intact.
- Use `ssh wa-gcp` from WSL with the pinned key. Check the known GCP identity separately. Never send test messages, receipts or typing indicators on a linked session. Keep public access disabled. No migration, deployment, remote write or credential change follows from a development request.

## Checkpoints

Update `STATE.md` at each meaningful implementation milestone, before a handoff and after a verified release. Keep it concise. Include what changed, tests and failures, the next safe step and separate local, staged, live and mirrored status. For read-only requests, return the proposed checkpoint in the chat. Do not fabricate a hash, a test pass or a deployment. Keep the full history in Git.
