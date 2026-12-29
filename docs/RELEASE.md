# Release and recovery checks

Read the current repository documentation and confirm actual paths and service definitions before use. This runbook authorises no action by itself. See `BASELINE.md` for the December comparison and rollback constraints.

## Responsibilities

| Location | Purpose |
|---|---|
| WSL Git checkout | Working source, tests, history, approved feature specification and checkpoint |
| GCP staging directory | Temporary verification of a specific release candidate, isolated from the live service |
| GCP `/opt/wa-archiver` | Installed application and runtime |
| GCP `/var/lib/wa-archive` | Live application data, session and queues |
| GCP `~/kit` | Local copy of the complete verified release kit |
| `gdrive:WhatsApp-Archive/_System_Project` | Documented source for the released recovery kit |
| `gdrive:WhatsApp-Archive/_System_Backup` | Database and paired-session backup process, separate from source control |

## First baseline and every release

1. Use the reviewed GCP SSH target. Compare `tailscale ip -4` on the destination to the expected IP recorded independently in your tailnet. Check the active service and its working directory. Hostname alone cannot distinguish the documented GCP and Azure machines.
2. Compare the installed application files to the matching paths in `~/kit`, including applicable service units at their real installed paths. Use the installer's source-to-runtime mapping. Exclude generated runtimes and dependency trees from this comparison. Preserve unexpected live changes and investigate differences before overwriting anything.
3. Compare the complete eligible GCP kit with Drive. The README's comparison below is read-only. Run only in the verified GCP user's session after confirming the paths and remote. Keep logs private.

```bash
/opt/wa-archiver/runtime/bin/rclone check "$HOME/kit" gdrive:WhatsApp-Archive/_System_Project \
  --exclude '/auth_info/**' --exclude '/rclone/**' --checkers 2
```

A nonzero result needs investigation. Never compensate for uncertainty by overwriting the newest-looking copy. Leave legacy credential directories untouched. Compare development against the last recorded release, accounting for intentional work since then.

## Candidate

- Select an exact reviewed Git commit. Record the source manifest and verify the candidate bytes. Use a clean source-only export with reviewed paths. Include required source, public files, tests, package lockfile, installer, services and release documentation. Keep local workflow documents, private handoffs and Git metadata outside release kits by default.
- Run isolated local tests first. If remote checks are authorised, stage candidate files separately under a disposable directory owned by the designated user. Give tests their own temporary `DATA_DIR`, `RCLONE_CONFIG`, `RCLONE_REMOTE`, `RCLONE_SERVE_URL` and loopback port. Disable the live socket and use synthetic data and fake or local-only services. Follow the project's existing isolated test fixtures.
- Check free memory and disk before VM tests. Prefer local builds and serial tests on this small host. Avoid competing with the live writer for memory, disk or ports. A production approval is separate from permission to inspect or test in staging.

## Production release

- Identify the exact candidate, affected services, expected downtime, migrations, validation and rollback plan. Confirm release scope, including kit publication. Preserve a versioned rollback copy of the existing application and kit. Verify the current backup and a database-consistent recovery point before any schema change. Keep live session state and unsynchronised media protected.
- The supplied `deploy.sh` offers fresh installation and restore. Both can switch the complete live data directory. Neither is a routine code updater. Where no verified code-only update path exists, prepare and rehearse one before release. Preserve the runtime, configuration, ownership and data outside the approved changes. Never start a second WhatsApp writer.
- After switching code, verify both systemd units, loopback media health, sanitised `/api/status` readiness, connection state, migration status and the changed behaviour. Do not expose raw status payloads or QR output. If unhealthy, stop promotion. Revert only through the rehearsed plan. Do not apply an incompatible rollback or overwrite newer live data with an older database.
- After verification, update `~/kit` and the Drive release kit with reviewed files only. Preview changes and check for version drift before copying. Avoid mirroring commands that delete extra files. Resolve intentionally retired files explicitly. Repeat both comparisons and record the results, release commit, IST time, rollback location and unresolved issues in `STATE.md`.
- If the application is healthy but a kit update fails, record “live verified, kit pending” and fix only that discrepancy. Never repeat a migration merely to retry a Drive upload.

## Private Spaces milestone 6 release candidate

**Local verdict** · All twelve acceptance cases passed with synthetic fixtures. No local release-path check is blocked. GCP staging requires separate approval, target verification and the resource checks below. Production, Azure, main and both release kits remain untouched.

Use the Git commit and full kit manifest to identify the build. All three releases use the package label `1.2.0`. Changes to this report, `STATE.md` and development tools do not change the exported package.

| Source commit | Kit / installed files | SHA-256 of `sha256sum` lines sorted by kit-relative path, without `./` |
|---|---:|---|
| December `5a4ab925d235ce4ad16b48ddfc72e31cdc1398c5` | 51 / 44 | `a162e9b98baee973fb548b71f6c93c5d5eaa1bdf2295a23486f9ba0d5685ef9e` |
| Milestone 5 `6b27cf482cea5e0e0c096299d459f8c9882e0ad2` | 69 / 62 | `9c67298252225d111fa2a97a0a7fee6445dba2294aafb90fe497d448b997ded3` |
| Milestone 6 `5520755949f9e4fd5c44657ec90a01e4760f4a82` | 69 / 62 | `78f10b1e324ced454b8a225d625d42673e2fb0e913388bead4813d926ed8757a` |

### Local rehearsal · 29 December 2026

The clean detached checkout at `5520755949f9e4fd5c44657ec90a01e4760f4a82` supplied the package. Two independent exports reproduced the three manifests and both updater plans. The baseline manifest matches the [verified December release](BASELINE.md#evidence-and-boundaries).

The first candidate restore at `47628e6` stopped **before cutover** when the installer ran the Saved Files test during capture (70/71 Node). Delaying the synthetic PDF read reproduced the failure. Case J now waits for verified bytes and checks the exact three result IDs. Case C checks exclusion during capture and inclusion during a stalled upload. The delayed test passed three consecutive runs. Only `tests/spaces.test.js` changed in the kit, so both plan IDs changed.

Two disposable Ubuntu 24.04 amd64 systemd 255 guests had separate root filesystems and loopback-only networking. The unmodified installers used checksum-verified cached Node 22.23.5, rclone 1.76.0, offline npm 10.9.9 and a single-job native SQLite build. A test-only loader mapped storage to a local path and replaced the WhatsApp transport and version checks. Session validation used synthetic placeholder data. Tailscale and available swap were simulated.

All 228 cached dependency hashes matched the lockfile. In the clean build, `npm --offline ls --omit=dev --all --json` flagged `@img/sharp-wasm32` and `@emnapi/runtime` as extraneous. Both are optional entries in the unchanged December lockfile. All 207 installed versions and integrity records matched, and resizing a fixture image loaded native Linux x64 Sharp. No dependency changes were needed.

- **Fresh** · `deploy.sh --fresh` on an empty guest passed 71 tests. Reboot and service restart preserved one Inbox, identity and empty outboxes. Verified installed bytes, ownership and modes for 62 files, HTTP bytes for all 23 public assets, both root-owned unit files, enabled state, service account, working directories, running binaries, zero unexpected restarts and loopback health. The non-secret environment file was 0644 as specified by the installer. The separate rclone configuration was 0600.
- **December baseline** · A separate December `--fresh` passed 50 tests, the 44-file comparison and 14 HTTP asset checks. Seeded direct, archived and group chats, five messages, two contacts, two pins of each type, reply and deletion state, an uncertain send, a move, three transcript uploads, participant work and local originals. The running writer blocked apply.
- **Direct upgrade** · With the writer stopped, applied the candidate, rolled back before any migration, started December and checked the old records. Stopped it and reapplied the same plan. Both switches preserved bytes, modes, owners and inodes of data, runtime, dependencies and configuration. Two migration passes and a restart preserved legacy row fingerprints and keys. Checked WAL, SQLite integrity, foreign keys, six FTS5 indexes, Hindi and original filename search and SQL/API Inbox guards.
- **Compatible rollback** · Switched the populated candidate to the exact milestone 5 build, started it, stopped it, reverted the fallback plan and restarted the candidate. Both read the same database. Seven links, a reference, a moved entry, a checklist reply, a private note, pins, shared ownership, two delayed attachment jobs and both outboxes matched. The pending group hold still blocked deletion.
- **December backup** · Used the real backup action on December and verified latest and dated database copies against one another, the synthetic session bundle and table fingerprints. Candidate `deploy.sh --restore` passed 71 tests, both validators and installed service checks. Before and after restart the legacy pins, messages, search, deletion markers, queued move and uncertain send survived. The older snapshot had no private entries or outbox files. The seven newer links returned 404.
- **Candidate backup** · Verified both database copies, session and table fingerprints again. Candidate `deploy.sh --restore` passed 71 tests, both validators and installed service checks. The archive identity, all seven links, checklist order and completion, reply, annotation, private note, routing record, pins and two owners of one PDF matched the snapshot. Both pending jobs returned with their retry schedules. Deleting the group with a pending capture still failed safely.
- **Media recovery** · Both owners downloaded the original PDF from the independent store. Removing the backing file or replacing it with the same bytes under a different identity returned 503. Returning the original object restored access. A missing or corrupt staged upload returned 404 and stayed pending. Restoring its separately saved bytes and the missing group original, then retrying each job, yielded three ready assets. Verified the exact downloads and shared ownership again after restart.
- **Legacy outbox** · The installer's previous data directory retained both outboxes. A pending move survived restore without its PDF. The download returned 404. Matched the separately held file to its message, chat incarnation, queued path, length and SHA-256. The original then downloaded byte for byte and the move remained queued. Left an unmatched original separate.
- **Installer failures** · A missing session backup and a nonempty fresh destination both failed before cutover with unchanged service PIDs. A simulated rejection of the restored session after cutover made the installer exit nonzero and restore the previous installation. Verified the original app, runtime, database and outbox inodes, environment checksum, running units, seven links, three ready assets, downloads and pending legacy move.
- **Updater interruptions** · Separately interrupted each real plan after every changed file during apply and rollback. All 68 recoveries returned the expected original file map and preserved the data, configuration, dependency, runtime and outbox sentinels. The updater suite also rejected drift and damaged backup bytes.

**Local scale check** · A separate synthetic December archive contained 50,000 messages across 100 conversations, 10,000 document names and 50 message pins. Using the unit's Node memory flags, the first candidate startup reached loopback status in 2.19 s. The observed startup high-water RSS was 127.81 MiB and the largest sampled WAL was 2.34 MiB. The checkpointed database grew from 41.50 to 43.00 MiB and remained 43.00 MiB after restart (1.29 s). All six FTS5 integrity checks, counts and a long filename suffix lookup in search and All Pins passed. This single WSL run used synthetic content and no linked session. It cannot predict live downtime or establish the 1 GB host's capacity.

### Acceptance evidence

The isolated run passed the installer syntax check, 51 JavaScript syntax checks, 71 Node tests (zero skips), 25 fault checks, 32 browser checks and 10 offline updater tests. Four cross-release checks cover the two rollback boundaries and independent recovery of both outboxes. The table summarizes [cases A–L](Private-Spaces-Implementation-Prompt.md#required-acceptance-scenarios).

| Case | Local evidence |
|---|---|
| A | Fresh install, direct upgrade, repeated migrations, restart and both snapshot formats. SQL and HTTP protection for the single Inbox. Legacy records and pin identities matched. |
| B | Saved one group PDF twice and once elsewhere. Ran expiry and permanent deletion separately on local files. Downloads and ZIP bytes matched through partial deletion. Last-owner cleanup removed the asset. |
| C | Interrupted capture and upload, raced expiry and erasure against a hold, restarted and retried. The pending capture stayed out of Saved Files. Staged bytes appeared during upload. Used mock listings and local files for missing, duplicate and replaced identities and lost acknowledgements. |
| D | Node removed and recreated a direct chat at the same address. The reference kept its annotation and stayed unresolved. The independent copy retained content. |
| E | Chrome moved and renamed, reopened a link after full reload, edited a distinct copy and checked the deleted target. Node confirmed 404. |
| F | Chrome exercised multiline paste, completion, reordering, editing, expansion, unchecking, reload and hidden search. A rejected write reverted visibly. Two tabs and an independent browser context received a missed edit on restart. |
| G | Fake self-chat delivery covered Hindi, case, multiple tags, captions, unknown tags, prefixes, URL fragments, spoofed names, archive/restore, replay and intentional repeats. |
| H | Chrome restored text, selection, reply and files across switches. Checked reload warnings, missing targets, discard, conflicts, failures and partial success with intercepted sends. |
| I | Chrome and fault tests covered note sync, edits, rename, archive and deletion. Events contained owner metadata only. No note reached alerts, previews, transcripts, search or outgoing calls. |
| J | Chrome and Node covered all scopes, mixed All Pins, 196 results with timestamp ties, cursor deletion, paging in both directions, unpin, original navigation, long filename suffixes, group expiry, retained copies, paired video and ZIP bytes. |
| K | Desktop and narrow touch emulation exercised edge menus, keyboard, Back, focus, stable scroll, selection, picker search and inline creation. Cancelling saved no messages. |
| L | Disconnected browser operations and fake socket traps recorded zero private sends, forwards, typing or receipts. Rechecked chats, groups, Files Vault, ZIP, backup and retention. |

Chrome 158 ran at 1280 px and emulated 375 and 320 px touch widths, including a 320 × 360 viewport. Two tabs shared browser storage. A third tab in another browser context had independent storage. Physical devices, OS notification delivery, live WhatsApp, live Drive, tailnet access, swap provisioning, network downloads during installation and resource use on the 1 GB host remain unverified. No GCP staging, kit publication or live change occurred.

### Reproduce the local checks

Use a clean checkout with all three commits and the locked dependencies. Verify `git status --porcelain` is empty before and after the run. Follow [the isolation procedure](BASELINE.md#reproducing-local-checks), including a new home, data and storage directories, loopback-only networking, an empty rclone config and the skipped socket. Run as an ordinary WSL user. Chrome, a Devanagari font and rclone are needed for the full rehearsal. Keep screenshots and logs private.

```bash
bash -n deploy.sh
for f in *.js public/*.js tests/*.js install/*.cjs tools/*.cjs; do node --check "$f" || exit 1; done
python3 -B tools/test_code_update.py -v
node tools/test_upgrade.cjs
node --test --test-concurrency=1 tests/*.test.js
python3 tests/faults.py
node tools/test_spaces_ui.cjs --screens
```

`tools/test_upgrade.cjs` uses the checked-out HEAD, Git exports, the real updater, application servers and local rclone. It shares the checkout's dependencies. The expanded test also passed on WSL with Node 22.23.2 and rclone 1.75.2. Node fixtures in `tests/spaces.test.js` exercise expiry explicitly. `tests/faults.py` injects socket, disk and transfer failures. The browser runner includes the actions, draft, private note and search suites.

The installed service checks require a disposable systemd machine. Use a new filesystem per installation, an isolated local rclone alias, synthetic backups and a fake socket. Run `deploy.sh --fresh` on the candidate and December kits separately. Apply the offline update to the populated December installation. Use candidate `deploy.sh --restore` for each recovery point. Compare installed bytes and modes against the kit after every switch. Check both units with `systemd-analyze verify wa-archiver.service wa-rclone-media.service`, their effective users, paths, enabled state and restart counts. Verify the loopback media endpoint, sanitized readiness and every static response. A successful installer exit alone does not establish data or media recovery.

### Reviewed offline code update

Use the development checkout's `tools/release_kit.py` for separate, previously absent output directories under a private temporary directory. It reads Git blobs, checks file modes, the installer lists, HTML IDs and local asset links, and reproduces the original December `.gitignore`. It excludes working documents, `tools/`, Git metadata and runtime data. Ship only the approved release paths. The updater and test tools stay outside the release kit.

```bash
python3 -B tools/release_kit.py 5a4ab925d235ce4ad16b48ddfc72e31cdc1398c5 "$OLD"
python3 -B tools/release_kit.py "$(git rev-parse HEAD)" "$NEW"
python3 -B tools/release_kit.py 6b27cf482cea5e0e0c096299d459f8c9882e0ad2 "$FALLBACK"
```

Compare all three manifests. A change requires a new review and rehearsal. The December publisher was specific to a single rollout and remains retired. The Linux helper `tools/code_update.py` supports like-for-like inventories and the complete 44 → 62 transition. It pins the specific installer and database validator changes. Packages, lockfile, postinstall patch, auth validator and units must match. It never installs the installer or units. Keep `runtime/`, `node_modules/`, configuration, session and data in place.

Use **disposable fixtures** for these commands. `APP` must be a private, application-owned installation with regular mode 0600 files owned by the invoking account and its primary group. The writer and any file editors must be stopped before applying. The standard application path checks the unit's inactive state. The operator controls services, backups, database compatibility and publication.

```bash
python3 -B tools/code_update.py preview --app "$APP" --before "$OLD" --candidate "$NEW"
# Review every path and set VERSION to the printed 64-character plan ID.
python3 -B tools/code_update.py apply --app "$APP" --before "$OLD" --candidate "$NEW" --version "$VERSION"
```

The direct plan is `f9b9e123b3fa7c572c86d81f11a612e60f8df10ea3da6313218c71e449c6337c` for **13 replacements and 18 additions**. Preview IDs cover the installed file maps. Check the complete kit manifest separately. The additions are eight server modules, nine public assets and the Spaces Node test. The database validator changes with the modules it imports. The lockfile, installed dependencies, runtime and units stay in place.

Each file is switched atomically. The set can be mixed after interruption. The helper saves replaced bytes and a manifest under `$APP/.wa-code/<version>/` and records the plan ID in `$APP/.wa-code/pending` before changing code. With that marker present, keep the service stopped, verify the plan ID and use `python3 -B tools/code_update.py recover --app "$APP" --version "$VERSION"`. This recovers the **before** inventory for an interrupted apply or rollback. Only verified additions absent from that inventory can be removed. Never discard the marker or overwrite unexpected bytes. With no marker, compare all files before deciding whether the switch completed. Retain a separate full kit.

### Rollout gates

1. **Before GCP staging**, obtain separate approval. Verify the pinned SSH identity, independently known GCP tailnet IP, instance, service user, paths and available resources. Repeat the baseline comparisons. Keep staging isolated, use synthetic data, restrict ports and keep Azure stopped. Measure first-start backfill time, peak memory, database and WAL growth on a representative fixture within the 1 GB host budget. No test may borrow the live session, data or Drive root.
2. **Before an approved release**, allow for a writer outage through the code switch, migration and checks. Determine the window from staging. Check pending record cleanup, uncertain sends and all queues. The [previous observations](BASELINE.md#decisions-to-carry-forward) included two conflicting alias moves, six transcript tasks and six held local originals. Recheck those counts and preserve all conflicting copies. Preserve the current app and kit. Verify the latest database and session backups. Stop the sole writer in a way that survives reboot and confirm it has exited. Take a consistent offline recovery point, including the current session, database with its committed WAL state, both outboxes and unsynchronised work. Use SQLite backup for a standalone database. Never copy just an active main database file.
3. **After applying**, compare every installed file and unit before allowing a start. The first start runs additive migrations in the existing database and builds four more FTS5 indexes. Check SQLite integrity and foreign keys, one protected Inbox, stable conversation identities, pins, search, direct links, holds, job ownership, outboxes and independent downloads. Verify both units and the private endpoints. Recheck verified backup completion. Stop on unexplained drift, data loss, bad indexes, a restart loop or unexpected queue behaviour. Keep both kits unchanged until live verification and separate publication approval.

### Rollback and restore boundary

| Situation | Safe action |
|---|---|
| Update completed, December database provably unchanged and no new writer ran | Stop the service. Use `python3 -B tools/code_update.py rollback --app "$APP" --version "$VERSION"` with the December → candidate plan. Verify all original bytes and the database before starting. |
| Candidate started, or migration may have begun | Preserve the latest recovery point. Never use the December file rollback on this database. Prefer fixing forward. For the tested migrated format, validate the stopped database with the candidate, then preview and apply a **separate** candidate → milestone 5 plan using `--before "$NEW" --candidate "$FALLBACK"`. Keep the same data, both outboxes and pending work. Recheck all gates. |
| Returning from the compatible fallback | With the writer stopped, use `rollback` with the **fallback plan ID** to restore the candidate. Verify the installed inventory before restart. |
| Incompatible or damaged data | Keep every newer copy. Restore a verified, matching recovery point in isolation, check records and bytes separately and reconcile changes before any approved cutover. |

Use the same offline helper for the separate fallback plan, only after confirming database compatibility. These commands refer to the disposable application above. Stop the writer before each switch.

```bash
python3 -B tools/code_update.py preview --app "$APP" --before "$NEW" --candidate "$FALLBACK"
# Review the fallback plan and set FALLBACK_VERSION to its printed ID.
python3 -B tools/code_update.py apply --app "$APP" --before "$NEW" --candidate "$FALLBACK" --version "$FALLBACK_VERSION"
# Verify the installation, start the fallback, check ownership and stop it before returning.
python3 -B tools/code_update.py rollback --app "$APP" --version "$FALLBACK_VERSION"
```

The fallback plan is `a2752d5f9166964575f89c274f9e625c448c7c353caf2ea574b3a86e66f8690b`. Only `space-sources.js`, `space-storage.js` and `tests/spaces.test.js` change. Milestone 5 understands this migrated schema and its source holds but lacks the new journal validation. Do not rely on it to diagnose corruption. December cannot protect independent copies or drain Spaces jobs. No other downgrade is qualified.

`deploy.sh --restore` checks both latest objects, then replaces the entire local data directory. `--fresh` requires an empty destination. Reserve these operations for recovery and installation. The latest database and session are separate objects. Verify a consistent pair and preserve the old directories. A restored service can resume storage work and backups on connection. Keep test restores isolated from the real archive root. The installer can attempt local rollback on failure. It cannot reverse remote writes or session changes.

**SQLite snapshots preserve ownership and jobs. Back up media separately.** Browser drafts stay on their device. Verify actual downloads against independently recorded sizes and digests. Confirm the expected parent and file identity. Keep the correct archive root and protect `media_outbox` originals and `space_outbox` staged uploads. Restore only verified matching bytes, retry the affected job, then check the resulting download and remaining owners. A pending group copy may recover from its original. A never-uploaded standalone file with no preserved bytes cannot be reconstructed.

An older snapshot loses newer messages, pins, edits, private records, routing decisions, deletion fences, uncertain-send records and later jobs. Deleted content may reappear. Both outboxes can contain newer files with no job in that snapshot, or the snapshot may expect files already moved or removed. Preserve both versions privately, match jobs to conversation incarnations or asset IDs and verify hashes before reconciliation. Never blindly merge or purge either outbox, replay sends or run a second writer.
