# December 2026 source and operating notes

## Evidence and boundaries

The 26 December release is the first local Git snapshot (`5a4ab925d235ce4ad16b48ddfc72e31cdc1398c5`). Previous work was done outside Git. No earlier project repository, refs, stashes or worktrees were found in the inspected WSL, Windows or GCP project locations. Older VM staging and rollback copies remain where they were. No synthetic commit dates or earlier authors were assigned.

On 27 December, the previously pinned SSH key, Tailscale address and independent GCP metadata instance ID agreed. Both service units were active as `kamlesh`, with no drop-ins; the writer reported zero restarts. The `1.2.0` label was checked against the actual source:

- 44 installed files matched the installer mapping by SHA-256 and mode (0600); both root-owned service files matched their kit sources with installed mode 0644. Only `deploy.sh` is executable in the kit. Git records executability; use private permissions on exports.
- All 51 eligible files in GCP `~/kit` matched the verified Drive project by path and content. No extra paths, duplicates, missing hashes or differences. The SHA-256 of the sorted `sha256sum` manifest is `a162e9b98baee973fb548b71f6c93c5d5eaa1bdf2295a23486f9ba0d5685ef9e`. Use the baseline commit to reproduce those exact bytes, including its original `.gitignore`.
- The latest VM staging kit and latest Windows source subset matched all 51 paths. Older exports predate later releases. The WSL staged source matched 42/42, and the local prior subset matched 41/41 against the complete VM rollback kit. The two focused tests were earlier variants; the released tests add parent and moved-media checks, timed waits and backup verification. No distinct unfinished application changes were found. Local one-off browser, benchmark and publication scripts remain outside Git.
- The pre-deletion kit matches the final Chats/Groups staging kit. The last eight changed files were `server.js`, `erase-store.js`, `erasure.js`, `public/app.js`, `public/archive-tools.js`, `tests/inbox.test.js`, `tests/faults.py` and `README.md`. The tested manifest SHA-256 was `3aca4a111827e6fd8640df029f063f71f18a0afe3201909cd836738196210c60`. The saved release logs show 50 Node passes and 19 integration checks.

GCP `~/wa-delete-rjvmJfib/before/` holds the complete **previous** kit. The old worker cannot drain `records` jobs or handle their index keys. Check the queue, finish cleanup with the current code and assess schema compatibility before considering rollback. Do not restore a stale database over newer messages. The previous release identified a pre-existing trigram mismatch on an isolated snapshot. The `substring_v2` migration rebuilds the derived index once; both indexes passed the prior release checks. Do not rerun migrations during source audits.

## Decisions to carry forward

- GCP is the only live writer. Keep Azure stopped and disabled with its data intact. Preserve private Tailscale access, ephemeral IPv4 and the existing small host. No public media or app ports, extra infrastructure or speculative IPv6 conversion. Keep both legacy credential directories excluded from all kit work.
- Node.js, SQLite via `better-sqlite3`, Baileys, plain browser JS, SSE and rclone must fit 1 GB RAM plus 2 GB swap. Preserve bounded queries and covering indexes, asynchronous compression, cached date formatting, bounded glibc arenas and the 384/2 MiB V8 old/semi-space limits. Avoid sustained RSS over 200 MiB. Limit photo memory to 8 MiB/96 entries; serialize decoding, disable Sharp caching and prioritize visible originals. Cancel obsolete fetches. Keep media proportions, full video frames, aligned captions and original document filenames distinct from Drive names and captions.
- Preserve the 250-message opening page and both cursor directions. Cache up to eight recent first pages for 15 minutes with 30-second revalidation. Retain ordered in-chat match keys, bounded context prefetch, exact IST date navigation, separate message and chat pins, and evidence-based outgoing receipt ticks. Pair verified dual-upload videos for display and pinning while retaining both IDs, originals, links and downloads. Never transcode to merge them.
- Keep Chats and Groups exclusive, filtering before pagination with independent archive/filter/scroll state. Mount one list; retain a bounded 50-row page per visited section. Contacts and Unsaved ID belong to Chats. Global search and Files Vault include both sections and archives. Preserve the shared 76 px rail, phone bottom bar, single pane through 820 px or small coarse-pointer landscape, and `visualViewport` keyboard handling. Prior mobile checks used browser emulation; physical devices remain unverified.
- Keep direct conversations indefinitely. Group expiry uses midnight IST two calendar months back, clamps month ends, keeps the cutoff day and protects shared files. Publish rename metadata transactionally before serialized Drive work. Resolve folder identity through exact parent listings; `lsjson --stat` can return a synthetic root without an ID.
- Keep the simple permanent confirmation and identity checks. Blocking on Drive or deleting all records synchronously caused unacceptable delays. Detach and clear private fields transactionally, persist replay markers and retry `records → folders → index` in bounded batches. Retain HTTP/SSE deduplication, new-incarnation checks, fresh inventory, duplicate and shortcut protection, file ownership and ID-rooted removal with an explicit file manifest. Preserve pending cleanup visibility. Backups wait for local cleanup and retry overlaps; ordinary snapshot rotation can retain older content. Network interruptions 408/428 retry within 30 seconds for the first ten minutes, then back off.

**Previous session observations, not remeasured during migration:** the isolated 8,943-message deletion acknowledged in 1.339 s versus 15.6 s for the prior synchronous SQLite step. Local cleanup took about 124 s and could briefly stall the loop (~1.94 s). A prior memory run peaked at 154.9 MiB after tuning, down from 233.2 MiB. Two queued alias moves had conflicting monthly transcript names, six transcript tasks were pending and six local originals were held by duplicate Drive paths. Keep the copies and durable retries. Recheck under separately approved operational scope before resolving any conflict.

## Reproducing local checks

The installer pins Node 22.23.5 and rclone 1.76.0. WSL used Node 22.23.2, npm 12.2.1, Python 3.12.3 and local rclone 1.75.2. Review lifecycle changes before installing. npm 12 blocked dependency scripts during plain `npm ci` and rejected project-scoped `--allow-scripts`. With the current lockfile and nvm headers, run these reviewed steps from a clean development checkout:

```bash
prefix=$(dirname "$(dirname "$(command -v node)")")
npm ci --ignore-scripts --no-fund --no-audit
node node_modules/@whiskeysockets/baileys/engine-requirements.js
node node_modules/protobufjs/scripts/postinstall.js
node "$prefix/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js" rebuild --release -j 1 --nodedir="$prefix" -C node_modules/better-sqlite3
node baileys-bot-compat.js
```

The test harnesses already override data, storage, socket and ports for spawned servers. For extra isolation use a fresh user/network namespace with only loopback, an empty temporary home and no production environment. Never start an unconfigured server.

```bash
bash -n deploy.sh
for f in *.js public/*.js tests/*.js install/*.cjs tools/*.cjs; do node --check "$f" || exit 1; done
python3 -B tools/test_code_update.py -v
env -i PATH="$PATH" LANG=C.UTF-8 TZ=Asia/Kolkata unshare -Urn bash -eu <<'SH'
ip link set lo up
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
export HOME="$tmp" TMPDIR="$tmp" PORT=0 WA_SKIP_SOCKET=1 DATA_DIR="$tmp/data"
export RCLONE_CONFIG=/dev/null RCLONE_REMOTE="$tmp/drive" RCLONE_SERVE_URL=http://127.0.0.1:1
node --test --test-concurrency=1 tests/*.test.js
python3 tests/faults.py
SH
```

The archive, Drive backups, pairing/session state, raw test logs and deployment scratch files are outside this repository. Recovery and release procedures are in `RELEASE.md`.

## Private Spaces browser rehearsal

Milestone 5 adds `node tools/test_spaces_ui.cjs --privacy-only` for H and I and `node tools/test_spaces_ui.cjs --search-only` for H and J. Run these inside the isolated loopback shell. The full command runs both. The two Chrome targets share browser storage for conflict tests. Mocked send responses never reach the server. Note sync, search, pins and downloads use the local server. The optional `--screens` flag writes synthetic screenshots to temporary directories. A local Devanagari font is needed for Hindi glyph inspection. Use `FONTCONFIG_FILE` inside the isolated environment for a temporary font configuration if necessary.

Use the Node fixtures for the milestone 4 schema upgrade, note ownership checks, cursor ties, deletion and group expiry with retained files. The fault fixture covers actual contact merge logic, send guards and backup validation with a fake socket and local rclone. Never reuse a real profile, data directory or rclone configuration.

Milestone 4 extends the same two-client rehearsal with synthetic chats, the shared actions menu, the destination picker, batch retries, retained downloads and link checks. Use `node tools/test_spaces_ui.cjs --actions-only` to run only those browser cases in the isolated shell. The full run includes all earlier browser cases. No real WhatsApp session or Drive remote is needed.

For milestone 2 and later, run `node tools/test_spaces_ui.cjs` inside the isolated loopback shell above with Google Chrome available as `google-chrome`. This optional development tool starts an isolated archive and two browser targets with a temporary profile. It exercises case F, including touch, a rejected write and a server restart. Milestone 3 adds synthetic file drop and paste, a lost upload response, file filters, explicit original navigation, live reference removal and retained annotations. It requires only the loopback interface and refuses actual root. Inside the single-user namespace Chrome sees namespace root, so this test uses Chrome's no-sandbox mode there. Use only the isolated synthetic fixture. The tool and Chrome stay out of release exports.
