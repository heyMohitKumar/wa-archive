# Project checkpoint

Update in place with IST dates and verified facts. Keep the full history in Git.

## Current position

**30 Dec 2026, 17:42 IST · Archive-only permanent deletion · verified locally**

- **Local** · `release/archive-only-delete` based on `ba9bd54`. Removed the WhatsApp checkbox and the combined server path. The archive endpoint rejects legacy `everyone: true` before mutation. The separate eligible WhatsApp revoke keeps the archived message and requires an acknowledgement. No schema, dependency or unit changes.
- **Checks** · Passed 76 Node tests, 35 fault checks, 45 Chrome checks, 10 updater checks, JS syntax, `bash -n deploy.sh` and `git diff --check`. Used synthetic chats and groups, simulated WhatsApp and emulated mobile. Verified zero WhatsApp calls for archive deletion and separate revocation with archive retention, including failure and concurrency cases.
- **Staging / live / mirrors** · Verified the GCP identity, previous 62 installed files, both units and both previous 69-file kits. Live at `ba9bd54`; GitHub main at `1edb80b`. Next: verify backup and indexes, rehearse the exact code switch, deploy, check the live app and publish the kits and GitHub main. Keep the unrelated session export outside Git.

## Last verified release

**30 Dec 2026, 17:19 IST · Space forwarding, Notes hashtags and Inbox controls · released**

- **Local** · `release/spaces-forward` at `ba9bd54acb9bc848a62edb33abf6ed60c016a65f`. Forward 1–50 entries from one Space to an existing WhatsApp chat or group. Personal annotations, hidden routing tags and completed items stay private. Inbox remains first without a space pin toggle. No schema or dependency change.
- **Notes** · Three recent messages had valid leading tags with no destination. Verified all three offer **Link #tag to a Space**. Leave the destination to the user. **Link and save** saves the selected message once, preserves manual saves and sets up future routing. No history sweep or live hashtag changes.
- **Checks / staging** · 76 Node, 33 fault, 44 Chrome, 10 updater and four upgrade checks passed in isolation, plus JS syntax, `bash -n deploy.sh` and `git diff --check`. Rehearsed the exact 12-file apply, rollback and reapply. Verified pinned GCP, baseline app, both kits, paired Drive backup, rollback copies and staged plan in `~/wa-forward-ba9bd54-laxqBQ6V/`.
- **Index repair** · Preflight found 23 stale `message_substrings` postings on eight messages with changed sender names. No missing postings. Rehearsed a rebuild on a copy. After offline backup, rebuilt only this derived index in a transaction. All 29 base tables matched before, during and after. SQLite integrity, foreign keys and all six FTS checks passed on the live snapshots and refreshed Drive backup. Investigate recurrence on sender renames separately.
- **Live** · Requested stop 17:12:47 IST, writer stopped 17:12:50, WhatsApp open 17:14:30. Verified 62 files and both units. Both services active and enabled, zero automatic restarts, media HTTP 200, private HTTPS only. Preserved 397 chat identities, 26,083 message keys, pins, Spaces, route decisions, deletion markers and outboxes. Read-only checks passed for recipient identity and filtering, four forwardable entries, Inbox, timelines and direct/group original download hashes.
- **UI / mirrors** · Matched all 23 private HTTPS assets and reran all 44 Chrome checks with those bytes, synthetic data and emulated mobile. No live test sends or receipts. Published 13 reviewed paths. At 17:18:35 IST, GCP `~/kit` and Drive `_System_Project` readback matched 69/69, manifest SHA-256 `bfd41fa49aac49f77dde7c4c007e26ff35920096530ba7eded12575a049ac4a1`. No Git push. Azure untouched.
- **Recovery** · Private GCP staging directory above retains `app-before/`, `kit-before/`, `backup-before/`, pre-repair `recovery/data.tar` and `before-reindex/standalone.sqlite`, both outbox inventories and post-repair `recovery/standalone.sqlite`. Verified the new latest and dated Drive database copies and paired session. Removed temporary validation extracts. Same-schema rollback to `c867e0d` uses stopped-writer plan `aca94086c1d0f253c2953198afb02d93cc4304dd3a3f23f23bbf56394227a5ac`. Preserve the latest database, session and outboxes.
- **Follow-up** · Two conflicting moves, six pending transcript uploads and six held originals remain unchanged. Preserve both sides for manual review. No uncertain sends, cleanup, downloads or pending Spaces jobs.

## Earlier releases

**30 Dec 2026, 13:08 IST · Permanent message deletion · released**

- **Local** · `release/permanent-messages` at `c867e0da27e0ccda3c1d3f4eacb7b3dd5dfce6e9`. Chats and Groups can permanently delete one message or a selection of up to 50. The WhatsApp checkbox defaults off. Eligible revocations run before archive removal. Unconfirmed requests retain the archive rows. Reused the cleanup queue, selective replay markers and existing Space ownership rules. No new dependencies or tables.
- **Verification** · 76 Node tests, 30 fault checks and 38 Chrome checks passed in isolation. Covered partial and missing WhatsApp acknowledgements, replay, search, Drive identity changes, restart, retained copies and two-tab draft and reply behaviour. A pending transcript upload succeeded on retry; local rclone bytes matched the rebuilt month. A separate 50-message fake-socket check, JS syntax, `bash -n deploy.sh` and `git diff --check` passed. Mobile was emulated.
- **Separate finding** · Reproduced a `message_substrings` integrity mismatch on unchanged `b65136e` with SQLite 3.49.2 during the synthetic repeated contact/file rename sequence, before deletion. Selected search postings and fresh-fixture index checks pass. All six indexes passed on both a production snapshot and the latest Drive backup. Investigate the synthetic rename case separately. No index rebuild or migration performed.
- **Staging** · Verified `~/wa-messages-e5Yl8N88/` on pinned GCP, the 14-file preview, both baseline kits and the paired Drive backup. Passed 10 updater tests, four upgrade checks and exact apply, rollback and reapply locally. No second writer.
- **Live** · Stopped at 13:00:53 IST. Verified full offline archive, paired session, both outboxes and standalone DB. Applied 14 files, verified all 62 and both units. WhatsApp open 13:02:26 (93 s offline). Both services active and enabled with zero automatic restarts; loopback media HTTP 200, private HTTPS only. Preserved 397 chat identities, 25,962 message keys, pins, Spaces, deletion markers and pending work. SQLite, foreign keys, six FTS checks, Inbox guards, timeline reads and original direct/group download hashes passed.
- **UI** · All 23 private HTTPS assets matched. Chrome at 1280 px (Chats) and emulated 320 px (Groups) verified checkbox eligibility, default, fit and cancellation with synthetic messages and blocked API calls. No live test deletions, sends or receipts.
- **Mirrors** · Published 15 reviewed paths at 13:07 IST. GCP `~/kit` and Drive `_System_Project` readback matched 69/69, manifest SHA-256 `34f87e3e8f40c68121d47f96e2a780e1046943cd6f186a6eb3cc55d40b986c85`. No Git push. Azure untouched.
- **Recovery** · Private GCP `~/wa-messages-e5Yl8N88/` retains `app-before/`, `kit-before/`, the verified Drive backup pair and `recovery/` with `data.tar`, `standalone.sqlite` and both outbox inventories. Removed temporary validation extracts. Same-schema rollback to `b65136e` uses stopped-writer plan `2f7089cd8351d0d37a128156b3dcaef4952adbb7fead76b03039105cddee850e`. Preserve current data, session, outboxes and deletion markers.
- **Follow-up** · Two conflicting moves, six pending transcript uploads and six held originals unchanged. Preserve both sides for manual review. No uncertain sends, cleanup or pending Spaces jobs. Continue checking the substring index on snapshots.

## Prior release

**30 Dec 2026, 11:59 IST · Spaces sidebar search · released**

- **Local** · `release/spaces-sidebar-search` at `b65136e7f3c378c8d7483a1c37ebe60bfc7fdb7c`. Spaces-only name, hashtag and entry search with matching Inbox fixed above pins. No schema, service, dependency or runtime change. Only this checkpoint is uncommitted.
- **Checks** · Syntax, 72 Node, 25 fault and 34 Chrome checks passed in isolation. Rehearsed five-file apply, rollback and reapply. Verified GCP identity, 62 files, both units, 69 baseline kit files and the latest Drive DB and paired session. Both synthetic loopback-only staging checks passed in 7.78 s with at least 372 MiB available. Staging exited.
- **Live** · Writer stopped 11:56:47 IST. Verified offline full data archive, paired session, both outbox states and standalone SQLite backup. Switched five files at 11:57:28. WhatsApp open at 11:57:36. Both services active and enabled, zero automatic restarts, loopback media HTTP 200. Rechecked all 62 files, both units, 23 HTTP assets, SQLite integrity, foreign keys, six FTS indexes, Inbox guards, both Spaces, 397 chat identities, 25,909 prior message keys, pins and outbox bytes. Verified read-only chat and group history and original downloads by length and SHA-256. Private HTTPS Chrome at 1280 and 320 px passed Inbox first/sticky, matching, empty results and clearing. No live entry writes, sends or receipts. Physical devices untested.
- **Mirrors** · Published six reviewed changes at 11:58 IST. GCP `~/kit` and Drive `_System_Project` readback matched 69/69, manifest SHA-256 `e981c7a55ca0af1fac4cde1b76fd17276088c1ec81d0bfaca1cc9c745c107ce4`. GitHub main was verified at `1edb80b` and left unchanged for this production-only request. Azure untouched.
- **Recovery** · Private GCP `~/wa-sidebar-b65136e-mAGPLp9B/` retains `app-before/`, `kit-before/`, the paired backup, and `recovery/data.tar` with `recovery/standalone.sqlite` and outbox inventory. Same-schema rollback to `1edb80b` uses the stopped-writer updater plan `750f07b8ae991756523ccf62f8b8dc9443085539a6df9ce5d715b5fe2653eb2b`. Keep the latest database, session and both outboxes together. Never open migrated data with December code.
- **Follow-up** · Preserve the two conflicting folder moves, six pending transcript uploads and six held originals. No uncertain sends, cleanup or pending Spaces jobs at final check. Continue checking the derived substring index on future snapshots.

## Previous release

Milestone 7 at `1edb80b` introduced Private Spaces and repaired a pre-existing substring index mismatch on 30 Dec. All 29 base tables matched across the rebuild. GCP `~/wa-m7-1edb80b-TbQdiCql/` retains the earlier pre-upgrade and pre-reindex recovery points. Both predate the index repair. The subsequent verified database and session backup passed all six index checks. See [the migration rollback boundary](docs/RELEASE.md#rollback-and-restore-boundary).

## Decisions to preserve

Keep private operations separate from WhatsApp. Forwarding requires an explicit WhatsApp recipient and confirmation. Group saves retain independent copies. Direct saves default to references. Allow intentional repeats and prevent replay duplicates. Auto-hide checked items and allow recovery. Keep Chats and Groups drafts browser-local. Preserve unified All Pins and private chat notes. Defer To-Do integration. See `docs/Private-Spaces-Implementation-Prompt.md`.
