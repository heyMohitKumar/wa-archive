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

## Offline code-only procedure

`tools/code_update.py` is for replacements of existing reviewed files on Linux. The December publisher was specific to one release, PID, tests and backup. Leave that script retired. The generic helper does no service control, health checks, backups of data, schema handling or publication. Keep `runtime/` and `node_modules/` in place. The current allowlist covers 39 replaceable files; manifests, lockfile, the dependency patch, validators, units and installer must stay unchanged. Check the full release diff for migration and dependency compatibility yourself before proceeding.

Rehearse with `python3 -B tools/test_code_update.py -v`. Use two separate reviewed 51-file kit exports and an isolated copy of the installed tree (44 regular files, mode 0600, private application root owned by the invoking application user). Use the release `.gitignore` when reconstructing the December kit. The checkout includes development files that do not belong in these exports. Confirm no other writer or file editor is active. In the following examples `APP`, `OLD` and `NEW` refer to **disposable fixtures**:

```bash
python3 tools/code_update.py preview --app "$APP" --before "$OLD" --candidate "$NEW"
# Review every listed path; set VERSION to the printed 64-character plan ID.
python3 tools/code_update.py apply --app "$APP" --before "$OLD" --candidate "$NEW" --version "$VERSION"
# After a completed update, only if the database remains compatible:
python3 tools/code_update.py rollback --app "$APP" --version "$VERSION"
# Alternative after an interrupted apply or rollback with a pending marker:
python3 tools/code_update.py recover --app "$APP" --version "$VERSION"
```

Each file is replaced atomically. The set is switched offline and can be mixed after interruption. The helper writes original bytes and a manifest below `$APP/.wa-code/<version>/`, then records the version in `$APP/.wa-code/pending` before changing any code. With a pending marker, keep the service stopped. Verify the ID against the reviewed plan and recover to the **before** state. Never delete the marker to bypass recovery. Investigate unexpected bytes or damaged snapshots privately. Without a marker, compare all files before deciding whether an operation completed. Retain a separate complete rollback kit.

For any future authorized operation, arrange a maintenance window, a compatible recovery point and a service stop that survives a reboot before replacing files. Check for pending record cleanup first. The standard application path also checks for an inactive unit. After verification, start only the designated writer, complete the production checks above and reconcile the kits separately. A rollback of files cannot undo database changes. The helper has only been exercised on local fixtures.

## Recovery boundary

No source kit or Git repository replaces database, session or media backups. A restored database can point to missing files. Verify the restore process separately with isolated fixtures. Keep the Azure fallback inactive unless the owner explicitly requests a planned cutover.
