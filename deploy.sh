#!/usr/bin/env bash
# Install the Drive kit on a Debian 12 / Ubuntu 22.04 or 24.04 systemd VM.
set -Eeuo pipefail
umask 077
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export LC_ALL=C DEBIAN_FRONTEND=noninteractive
die() { echo "deploy: $*" >&2; exit 1; }
log() { echo "[deploy] $*"; }
usage() { echo 'Usage: sudo ./deploy.sh --restore | --fresh' >&2; }
if (($# == 0)) && [[ -t 0 ]]; then
  read -rp 'Mode (restore or fresh): ' choice
  set -- "--$choice"
fi
if (($# != 1)) || [[ $1 != --restore && $1 != --fresh ]]; then usage; exit 2; fi
MODE=${1#--}
(( EUID == 0 )) || die 'Run with sudo.'
USER_NAME=kamlesh
USER_HOME=$(getent passwd "$USER_NAME" | cut -d: -f6) || die 'Create the kamlesh login account first.'
[[ $USER_HOME =~ ^/[A-Za-z0-9_./-]+$ && -d $USER_HOME && $(id -u "$USER_NAME") != 0 ]] || die 'Invalid kamlesh home or UID.'
GROUP_NAME=$(id -gn "$USER_NAME")
KIT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
APP=/opt/wa-archiver DATA=/var/lib/wa-archive ENVFILE=/etc/wa-archiver.env
CONFIG=$USER_HOME/.config/rclone/rclone.conf
units=(wa-rclone-media.service wa-archiver.service)
public=(index.html search.css search.js chat-private.css chat-notes.js drafts.js spaces.js spaces.css space-actions.js space-actions.css app.js conversation.js archive-tools.js sidebar.js desktop-alerts.js notification-worker.js styles.css manifest.webmanifest favicon.ico icon-32.png icon-192.png icon-512.png apple-touch-icon.png)
modules=(unified-search.js search-index.js chat-private.js spaces.js space-routing.js space-sources.js space-storage.js space-files.js archive-search.js server.js socket-retry.js video-pairs.js live-chat.js archive-changes.js profile-cache.js inbox.js erase-store.js erasure.js bot-content.js bot-recovery.js baileys-bot-compat.js direct-alerts.js archive-utils.js archive-storage.js group-retention.js)
tests=(spaces.test.js search.test.js bot.test.js inbox.test.js direct-alerts.test.js archive-features.test.js storage.test.js group-retention.test.js socket-retry.test.js)
files=(package.json package-lock.json "${modules[@]}" "${public[@]/#/public/}" "${tests[@]/#/tests/}" tests/faults.py install/validate-auth.py install/validate-db.cjs)
for f in "${files[@]}" "${units[@]/#/services/}"; do [[ -f $KIT/$f && -s $KIT/$f ]] || die "Incomplete project kit: missing or empty $f"; done
# shellcheck source=/dev/null
. /etc/os-release
case "$ID:$VERSION_ID" in debian:12|ubuntu:22.04|ubuntu:24.04) ;; *) die "Unsupported host: $ID $VERSION_ID";; esac
case $(dpkg --print-architecture) in
  amd64) node_arch=x64; rc_arch=amd64; node_sum=cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8; rc_sum=b00f00b3266c3764413afe599d3ec316f6f43b3e0ea8a0bc1d186d2133e46df7 ;;
  arm64) node_arch=arm64; rc_arch=arm64; node_sum=2babb9eb5264860d540849f4b064a6fbdebcdc323657d9d382ce23d313fd5e09; rc_sum=ee169016675e23a69d77240565133ff7dbc9b33d16fa8f7053d4af39f1eaeb78 ;;
  *) die 'The deployment kit supports amd64 and arm64.';;
esac
[[ -d /run/systemd/system ]] || die 'Boot this machine with systemd.'
systemctl show --property=Version --value >/dev/null || die 'Cannot reach the system systemd manager.'
exec 9>/run/lock/wa-archive-deploy.lock
flock -n 9 || die 'Another deployment is running.'
run_id=$(cat /proc/sys/kernel/random/uuid)
if [[ $MODE == fresh ]]; then default_remote="gdrive:WhatsApp-Archive-Fresh-${run_id:0:8}"; else default_remote=gdrive:WhatsApp-Archive; fi
REMOTE=${WA_ARCHIVE_REMOTE:-$default_remote}
[[ $REMOTE =~ ^[A-Za-z0-9_-]+:[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)*$ ]] || die 'Use a named rclone remote and a simple non-root folder path.'
case /${REMOTE#*:}/ in */../*|*/./*) die 'Invalid remote folder.';; esac
log "Mode: $MODE; service user: $USER_NAME; Drive root: $REMOTE"
work=$(mktemp -d /var/tmp/wa-deploy.XXXXXXXX)
app_stage='' data_stage='' prior_app='' prior_data='' prior_conf=''
cutover=0 app_new=0 data_new=0 conf_changed=0 enabled_changed=0
declare -A was_running was_enabled
finish() {
  local rc=$? u rollback_ok=1
  trap - EXIT INT TERM HUP ERR; set +e
  if (( rc != 0 && cutover )); then
    echo 'Deployment failed during cutover. Restoring the previous local installation.' >&2
    if (( app_new || data_new || conf_changed )); then
      for u in wa-archiver.service wa-rclone-media.service; do
        if [[ $(systemctl show -p LoadState --value "$u") != not-found ]]; then systemctl stop "$u" || rollback_ok=0; fi
      done
    fi
    if (( rollback_ok )); then
      if (( enabled_changed )); then systemctl disable "${units[@]}" || rollback_ok=0; fi
      if (( app_new )); then mv -T "$APP" "$app_stage" || rollback_ok=0; fi
      if (( data_new )); then mv -T "$DATA" "$data_stage" || rollback_ok=0; fi
      if [[ -e $prior_app/app ]]; then mv -T "$prior_app/app" "$APP" || rollback_ok=0; fi
      if [[ -e $prior_data/data ]]; then mv -T "$prior_data/data" "$DATA" || rollback_ok=0; fi
      if (( conf_changed )); then
        for u in "$ENVFILE" "${units[@]/#//etc/systemd/system/}"; do
          rm -f -- "$u" || rollback_ok=0
          if [[ -e $prior_conf/${u##*/} || -L $prior_conf/${u##*/} ]]; then cp -a "$prior_conf/${u##*/}" "$u" || rollback_ok=0; fi
        done
        systemctl daemon-reload || rollback_ok=0
      fi
      for u in "${units[@]}"; do
        if (( enabled_changed && was_enabled[$u] )); then systemctl enable "$u" || rollback_ok=0; fi
        if (( was_running[$u] )); then systemctl start "$u" || rollback_ok=0; fi
      done
    fi
    if (( ! rollback_ok )); then echo "Rollback incomplete; inspect $prior_app $prior_data $prior_conf and journalctl before retrying." >&2; fi
  fi
  rm -rf -- "$work"
  if (( rollback_ok )); then
    for u in "$app_stage" "$data_stage"; do if [[ -n $u && -d $u ]]; then rm -rf -- "$u"; fi; done
    for u in "$prior_app" "$prior_data" "$prior_conf"; do if [[ -n $u && -d $u && -z $(ls -A "$u") ]]; then rmdir "$u"; fi; done
  fi
  exit "$rc"
}
trap finish EXIT
trap 'exit 130' INT; trap 'exit 143' TERM HUP
trap 'echo "deploy: failed at line $LINENO (exit $?)" >&2' ERR

# Dedicated swap file: do not reformat a distro swapfile or record a failed swapon.
swapfile=/wa-archive.swap
if (( $(awk '/MemTotal:/{print $2}' /proc/meminfo) < 2097152 && $(awk '/SwapTotal:/{print $2}' /proc/meminfo) < 1500000 )); then
  log 'Preparing 2 GiB swap for the low-memory VM.'
  if [[ ! -e $swapfile && ! -L $swapfile ]]; then
    tmp_swap=$(mktemp /.wa-swap.XXXXXXXX)
    if ! dd if=/dev/zero of="$tmp_swap" bs=1M count=2048 status=none || ! mkswap "$tmp_swap" >/dev/null; then rm -f "$tmp_swap"; die 'Could not allocate swap; check free disk space.'; fi
    mv -T "$tmp_swap" "$swapfile"
  fi
  [[ -f $swapfile && ! -L $swapfile && $(stat -c '%u:%a' "$swapfile") == 0:600 ]] || die "Unexpected swap file: $swapfile"
  if ! awk -v p="$swapfile" '$1==p{f=1} END{exit !f}' /proc/swaps; then swapon "$swapfile"; fi
  (( $(awk '/SwapTotal:/{print $2}' /proc/meminfo) >= 1500000 )) || die 'Insufficient active swap.'
fi
if awk -v p="$swapfile" '$1==p{f=1} END{exit !f}' /proc/swaps && ! awk -v p="$swapfile" '$1==p&&$3=="swap"{f=1} END{exit !f}' /etc/fstab; then
  printf '%s none swap sw 0 0\n' "$swapfile" >> /etc/fstab
fi

packages=(ca-certificates curl unzip xz-utils gzip tar git build-essential python3 python3-setuptools sqlite3 util-linux tzdata)
missing=(); for pkg in "${packages[@]}"; do [[ $(dpkg-query -W -f='${db:Status-Status}' "$pkg" 2>/dev/null) == installed ]] || missing+=("$pkg"); done
apt_update() { apt-get -o APT::Update::Error-Mode=any -o Acquire::Retries=3 update; }
if ((${#missing[@]})); then apt_update; apt-get install -y --no-install-recommends "${missing[@]}"; fi
fetch() { curl --proto '=https' --tlsv1.2 --fail --location --silent --show-error --retry 3 --connect-timeout 15 --max-time 600 "$1" -o "$2"; }
if [[ ! -x /usr/bin/tailscale ]]; then
  fetch "https://pkgs.tailscale.com/stable/$ID/$VERSION_CODENAME.noarmor.gpg" "$work/tailscale.gpg"
  install -m 0644 "$work/tailscale.gpg" /usr/share/keyrings/tailscale-archive-keyring.gpg
  printf 'deb [signed-by=/usr/share/keyrings/tailscale-archive-keyring.gpg] https://pkgs.tailscale.com/stable/%s %s main\n' "$ID" "$VERSION_CODENAME" > "$work/tailscale.list"
  install -m 0644 "$work/tailscale.list" /etc/apt/sources.list.d/tailscale.list
  apt_update; apt-get install -y --no-install-recommends tailscale
fi
systemctl enable --now tailscaled.service
if [[ -n ${TAILSCALE_AUTHKEY:-} ]]; then
  printf '%s' "$TAILSCALE_AUTHKEY" > "$work/ts-key"; unset TAILSCALE_AUTHKEY
  tailscale up --auth-key="file:$work/ts-key" --ssh --operator="$USER_NAME" --timeout=60s; rm "$work/ts-key"
fi

# Keep Node/npm, its build headers and rclone identical in the installer and units.
cache=/var/cache/wa-archiver-install
install -d -m 0700 "$cache"
artifact() { local name=$1 url=$2 sum=$3
  if ! (cd "$cache" && printf '%s  %s\n' "$sum" "$name" | sha256sum --check --status) 2>/dev/null; then
    fetch "$url/$name" "$work/$name"
    (cd "$work" && printf '%s  %s\n' "$sum" "$name" | sha256sum --check)
    install -m 0600 "$work/$name" "$cache/$name"
  fi
}
node_file="node-v22.23.5-linux-$node_arch.tar.xz"; rc_base="rclone-v1.76.0-linux-$rc_arch"
artifact "$node_file" 'https://nodejs.org/dist/v22.23.5' "$node_sum"
artifact "$rc_base.zip" 'https://downloads.rclone.org/v1.76.0' "$rc_sum"

app_stage=$(mktemp -d /opt/.wa-stage.XXXXXXXX); data_stage=$(mktemp -d /var/lib/.wa-stage.XXXXXXXX)
chown "$USER_NAME:$GROUP_NAME" "$app_stage" "$data_stage"
chmod 0700 "$data_stage"
as_user() ( cd "$app_stage"; runuser -u "$USER_NAME" -- env -i HOME="$USER_HOME" USER="$USER_NAME" LOGNAME="$USER_NAME" LANG=C.UTF-8 PATH="$app_stage/runtime/bin:/usr/local/bin:/usr/bin:/bin" RCLONE_CONFIG="$CONFIG" RCLONE_ASK_PASSWORD=false "$@"; )
for f in "${files[@]}"; do install -D -o "$USER_NAME" -g "$GROUP_NAME" -m 0600 "$KIT/$f" "$app_stage/$f"; done
# install -D makes root-owned intermediate directories. Only the new tree is re-owned.
chown -R "$USER_NAME:$GROUP_NAME" "$app_stage"
as_user mkdir "$app_stage/runtime"
as_user tar -xJ --strip-components=1 --no-same-owner -C "$app_stage/runtime" < "$cache/$node_file"
unzip -p "$cache/$rc_base.zip" "$rc_base/rclone" | as_user tee "$app_stage/runtime/bin/rclone" >/dev/null
as_user chmod 0755 "$app_stage/runtime/bin/rclone"
as_user node --version; as_user rclone version

as_user mkdir -p "${CONFIG%/*}"
if ! as_user test -e "$CONFIG"; then
  cfg=$KIT/rclone/rclone.conf; [[ -s $cfg ]] || cfg=$KIT/rclone.conf
  [[ -s $cfg ]] || die "Configure rclone as $USER_NAME first; no existing or bundled rclone.conf."
  # Positional parameters below belong to the unprivileged shell.
  # shellcheck disable=SC2016
  as_user sh -ec 'umask 077; t=$(mktemp "$1.XXXXXXXX"); cat > "$t"; mv -T "$t" "$1"' sh "$CONFIG" < "$cfg"
fi
as_user chmod 0600 "$CONFIG"
if ! as_user test -r "$CONFIG" || ! as_user test -w "$CONFIG" || ! as_user test -w "${CONFIG%/*}"; then die 'Service account must be able to read and refresh rclone credentials.'; fi
as_user rclone listremotes > "$work/remotes"
grep -Fxq "${REMOTE%%:*}:" "$work/remotes" || die "Configured remote ${REMOTE%%:*}: is missing for $USER_NAME."
rc() { as_user rclone "$@" --retries 2 --low-level-retries 3 --contimeout 15s --timeout 60s --transfers 1 --checkers 2; }
as_user mkdir -m 0700 "$data_stage"/{auth_info,db,db_backup,transcripts,media_tmp,media_outbox}
backup=$REMOTE/_System_Backup
hash_of() { local line; line=$(rc md5sum "$1") || return 1; [[ $line =~ ^([a-fA-F0-9]{32})[[:space:]] ]] || { echo "No verifiable MD5 for $1" >&2; return 1; }; printf '%s\n' "${BASH_REMATCH[1],,}"; }
if [[ $MODE == restore ]]; then
  log 'Downloading and checking both latest backups as the service user.'
  db_hash=$(hash_of "$backup/archive.sqlite") || die "Cannot verify required latest database: $backup/archive.sqlite"
  auth_hash=$(hash_of "$backup/auth_info.tar.gz") || die "Cannot verify required latest session: $backup/auth_info.tar.gz"
  rc copyto "$backup/archive.sqlite" "$data_stage/db/archive.sqlite"
  rc copyto "$backup/auth_info.tar.gz" "$data_stage/auth.tgz"
  (cd "$data_stage"; printf '%s  %s\n' "$db_hash" db/archive.sqlite "$auth_hash" auth.tgz | md5sum -c -)
  [[ $(hash_of "$backup/archive.sqlite") == "$db_hash" && $(hash_of "$backup/auth_info.tar.gz") == "$auth_hash" ]] || die 'Backup changed during download; retry after the backup completes.'
  as_user gzip -t "$data_stage/auth.tgz"
  as_user python3 "$app_stage/install/validate-auth.py" "$data_stage/auth.tgz" "$data_stage/auth_info"
  as_user rm "$data_stage/auth.tgz"
else
  rc mkdir "$REMOTE"; rc lsf "$REMOTE" --max-depth 1 > "$work/fresh-list"
  [[ ! -s $work/fresh-list ]] || die 'Fresh mode requires an empty Drive folder; choose a different WA_ARCHIVE_REMOTE.'
fi
# A read-only OAuth grant can restore files but cannot run this archive.
probe=".wa-deploy-probe-$run_id"; printf '%s' "$run_id" | as_user tee "$data_stage/$probe" >/dev/null
rc copyto "$data_stage/$probe" "$REMOTE/$probe" --immutable
[[ $(hash_of "$REMOTE/$probe") == "$(md5sum "$data_stage/$probe" | cut -d' ' -f1)" ]] || die 'Drive write verification failed.'
rc deletefile "$REMOTE/$probe" --drive-use-trash=false; as_user rm "$data_stage/$probe"

log 'Installing locked production dependencies (including the Baileys compatibility hook).'
(
  cd "$app_stage"
  as_user env npm_config_jobs=1 MAKEFLAGS=-j1 npm_config_nodedir="$app_stage/runtime" npm_config_engine_strict=true NODE_OPTIONS=--max-old-space-size=384 npm ci --omit=dev --no-audit --no-fund --foreground-scripts
  as_user node --test --test-concurrency=1 "${tests[@]/#/tests/}"
  if [[ $MODE == restore ]]; then as_user node install/validate-db.cjs "$data_stage/db/archive.sqlite"; fi
)

printf 'HOME=%s\nRCLONE_CONFIG=%s\nRCLONE_REMOTE=%s\nRCLONE_ASK_PASSWORD=false\n' "$USER_HOME" "$CONFIG" "$REMOTE" > "$work/environment"
for u in "${units[@]}"; do install -m 0644 "$KIT/services/$u" "$work/$u"; done
prior_app=$(mktemp -d /opt/.wa-previous.XXXXXXXX); prior_data=$(mktemp -d /var/lib/.wa-previous.XXXXXXXX); prior_conf=$(mktemp -d /etc/.wa-previous.XXXXXXXX)
for f in "$ENVFILE" "${units[@]/#//etc/systemd/system/}"; do if [[ -e $f || -L $f ]]; then cp -a "$f" "$prior_conf/"; fi; done
for u in "${units[@]}"; do
  was_running[$u]=0; was_enabled[$u]=0
  if [[ $(systemctl show -p LoadState --value "$u") == not-found ]]; then continue; fi
  if systemctl is-active --quiet "$u"; then was_running[$u]=1; fi
  if systemctl is-enabled --quiet "$u"; then was_enabled[$u]=1; fi
done
log 'Staging passed; switching the local services.'
cutover=1
for u in wa-archiver.service wa-rclone-media.service; do
  if [[ $(systemctl show --value -p LoadState "$u") != not-found ]]; then systemctl stop "$u"; fi
done
if [[ -e $APP ]]; then mv -T "$APP" "$prior_app/app"; fi
if [[ -e $DATA ]]; then mv -T "$DATA" "$prior_data/data"; fi
mv -T "$app_stage" "$APP"; app_new=1
mv -T "$data_stage" "$DATA"; data_new=1
conf_changed=1
install -m 0644 "$work/environment" "$prior_conf/new-env"; mv -T "$prior_conf/new-env" "$ENVFILE"
for u in "${units[@]}"; do install -m 0644 "$work/$u" "$prior_conf/new-unit"; mv -T "$prior_conf/new-unit" "/etc/systemd/system/$u"; done
systemctl daemon-reload
systemctl start wa-rclone-media.service
wait_media() { local i; for ((i=0;i<30;i++)); do if curl -fsS --max-time 2 http://127.0.0.1:8081/ -o /dev/null 2>/dev/null && systemctl is-active --quiet wa-rclone-media.service; then return 0; fi; sleep 1; done; return 1; }
wait_media || die 'Media server did not become ready. See journalctl -u wa-rclone-media.'
systemctl start wa-archiver.service
wait_app() { local i state pid media_pid prior=''; for ((i=0;i<120;i++)); do
  if curl -fsS --max-time 2 http://127.0.0.1:3000/api/status -o "$work/status" 2>/dev/null; then
    state=$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); assert isinstance(d["stats"]["totalMessages"],int); print(d["state"])' "$work/status") || return 1
    if [[ $state == logged_out || $MODE == restore && $state == qr ]]; then echo 'Session is not accepted by WhatsApp.' >&2; return 1; fi
    if [[ $state == open || $MODE == fresh && $state == qr ]] && systemctl is-active --quiet wa-archiver.service && systemctl is-active --quiet wa-rclone-media.service; then
      pid=$(systemctl show -p MainPID --value wa-archiver.service); media_pid=$(systemctl show -p MainPID --value wa-rclone-media.service)
      if [[ $pid != 0 && $media_pid != 0 && $prior == "$pid:$media_pid" ]]; then return 0; fi
      prior="$pid:$media_pid"
    else prior=''; fi
  else prior=''
  fi
  sleep 1
done; return 1; }
wait_app || die 'Archive readiness failed. See journalctl -u wa-archiver. Restore requires a connected session; fresh mode requires QR or connected.'
enabled_changed=1; systemctl enable "${units[@]}"
cutover=0
log "Deployment ready: $MODE, $REMOTE, http://127.0.0.1:3000/"
for f in "$prior_app/app" "$prior_data/data"; do if [[ -e $f ]]; then log "Retained prior installation: $f"; fi; done
if [[ -n $(ls -A "$prior_conf") ]]; then log "Prior service configuration: $prior_conf"; fi
log "For tailnet access if not already connected: sudo tailscale up --ssh --operator=$USER_NAME"
