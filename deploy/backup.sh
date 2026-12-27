#!/bin/bash
set -euo pipefail
libreoj_backup_root="${HYHOJ_ROOT:-/opt/LLMOJ}"
libreoj_backup_args=("$@")
libreoj_backup_encrypt_to=""
libreoj_backup_copy_to=""
libreoj_backup_keep=0
libreoj_backup_usage='Usage: sudo bash deploy/backup.sh [--prefix /opt/LLMOJ] [--encrypt-to KEY.asc] [--copy-to DESTINATION] [--keep N]
  --encrypt-to  encrypt the backup for this OpenPGP public key file; only the matching private key can read it
  --copy-to     copy the backup and its checksum to a directory or to user@host:directory (rsync over SSH)
  --keep        keep only the newest N backups in backups/ (older ones are deleted after a successful backup)
HYHOJ_ROOT supplies the default installation directory.
'
while (($#)); do
    case "$1" in
        --prefix|--encrypt-to|--copy-to|--keep)
            (($# >= 2)) || { printf 'Missing value for %s\n' "$1" >&2; exit 1; }
            case "$1" in
                --prefix) libreoj_backup_root=$2 ;;
                --encrypt-to) libreoj_backup_encrypt_to=$2 ;;
                --copy-to) libreoj_backup_copy_to=$2 ;;
                --keep) libreoj_backup_keep=$2 ;;
            esac
            shift 2 ;;
        --help|-h)
            printf '%s' "$libreoj_backup_usage"
            exit 0 ;;
        *) printf 'Unknown argument: %s\n' "$1" >&2; exit 1 ;;
    esac
done
[[ "$libreoj_backup_root" == /* ]] || { printf 'Use an absolute installation directory\n' >&2; exit 1; }
[[ "$libreoj_backup_keep" =~ ^[0-9]{1,4}$ ]] || { printf -- '--keep needs a number of backups (0 keeps all)\n' >&2; exit 1; }
if [ "$EUID" -ne 0 ]; then exec sudo bash "$0" "${libreoj_backup_args[@]}"; fi
umask 077
libreoj_backup_root="$(realpath -e "$libreoj_backup_root")"
for libreoj_backup_directory in config data deploy; do
    [[ -d "$libreoj_backup_root/$libreoj_backup_directory" ]] || { printf 'Missing instance directory: %s\n' "$libreoj_backup_root/$libreoj_backup_directory" >&2; exit 1; }
done
if [[ -n "${HYHOJ_AI_STATE_DIR:-}" && "$(realpath -m "$HYHOJ_AI_STATE_DIR")" != "$libreoj_backup_root/data/ai" ]]; then
    printf 'Custom AI key directory is outside this backup. Include it in a coordinated backup.\n' >&2
    exit 1
fi
if [[ -L "$libreoj_backup_root/data/ai" || -L "$libreoj_backup_root/data/minio" || -L "$libreoj_backup_root/data/mariadb" ]]; then
    printf 'A linked data directory cannot be captured safely. Use a coordinated storage snapshot.\n' >&2
    exit 1
fi
# Checked before anything is stopped: a key that can't be used would only fail after the archive was written.
libreoj_backup_gnupg=""
if [[ -n "$libreoj_backup_encrypt_to" ]]; then
    [[ -f "$libreoj_backup_encrypt_to" ]] || { printf 'No public key file: %s\n' "$libreoj_backup_encrypt_to" >&2; exit 1; }
    command -v gpg >/dev/null || { printf 'Encrypting needs gpg (apt install gnupg)\n' >&2; exit 1; }
    # A keyring of its own: root's keyring is neither read nor changed
    libreoj_backup_gnupg="$(mktemp -d)"
    if ! printf 'check' | gpg --homedir "$libreoj_backup_gnupg" --batch --quiet --trust-model always \
        --recipient-file "$libreoj_backup_encrypt_to" --encrypt >/dev/null 2>&1; then
        rm -rf "$libreoj_backup_gnupg"
        printf 'The file %s is not an OpenPGP public key that can encrypt\n' "$libreoj_backup_encrypt_to" >&2
        exit 1
    fi
fi
if [[ -n "$libreoj_backup_copy_to" ]]; then
    command -v rsync >/dev/null || { printf 'Copying needs rsync (apt install rsync)\n' >&2; exit 1; }
fi
# Share the installer/upgrade/resize maintenance lock: never stop or copy an instance they are changing.
[[ ! -L /run/libreoj-installer ]] || { printf 'Unsafe maintenance lock directory\n' >&2; exit 1; }
install -d -m 0700 -o root -g root /run/libreoj-installer
exec 9>/run/libreoj-installer/lock
flock -n 9 || { printf 'Another installation, upgrade or maintenance task is running\n' >&2; exit 1; }
install -d -m 0700 "$libreoj_backup_root/backups"
libreoj_backup_file="$libreoj_backup_root/backups/libreoj-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
[[ -z "$libreoj_backup_encrypt_to" ]] || libreoj_backup_file="$libreoj_backup_file.gpg"
libreoj_backup_installed() { [[ -n "$(systemctl show "$1" --property=FragmentPath --value 2>/dev/null)" ]]; }
# Only units installed for this role (a web-only installation has no judge), in stop order.
libreoj_backup_units=()
for libreoj_backup_unit in libreoj-nginx.service libreoj-judge.service libreoj-backend.service libreoj-minio.service libreoj-redis.service libreoj-mariadb.service; do
    if libreoj_backup_installed "$libreoj_backup_unit"; then libreoj_backup_units+=("$libreoj_backup_unit"); fi
done
((${#libreoj_backup_units[@]})) || { printf 'No LLMOJ services are installed\n' >&2; exit 1; }
# Keep the target in its original state. Starting it would pull every Wants= service back in.
# Queue the stop/start halves together: an operator's later stop cancels a pending start, even if
# the service is already quiescent. The ordering unit holds the start halves until the archive is closed.
libreoj_backup_active=()
libreoj_backup_masked=()
for libreoj_backup_unit in "${libreoj_backup_units[@]}"; do
    if systemctl is-active --quiet "$libreoj_backup_unit"; then
        libreoj_backup_unit_state="$(systemctl show "$libreoj_backup_unit" --property=UnitFileState --value)"
        case "$libreoj_backup_unit_state" in
            masked*) libreoj_backup_masked+=("$libreoj_backup_unit") ;;
            *)       libreoj_backup_active+=("$libreoj_backup_unit") ;;
        esac
    fi
done
libreoj_backup_gate_file="$(mktemp /run/libreoj-installer/backup-gate.XXXXXXXX)"
libreoj_backup_gate="libreoj-backup-${libreoj_backup_gate_file##*.}.service"
exec 8>"$libreoj_backup_gate_file"
flock -x 8
libreoj_backup_restored=0
libreoj_backup_restore() {
    ((libreoj_backup_restored)) && return 0
    libreoj_backup_restored=1
    # The lock is also released by the kernel if the backup processes exit unexpectedly.
    flock -u 8
    exec 8>&-
    local pending
    while true; do
        pending="$(systemctl list-jobs --no-legend --no-pager --plain "$libreoj_backup_gate" "${libreoj_backup_units[@]}")" || return 1
        [[ -n "$pending" ]] || break
        sleep 0.2
    done
    rm -f -- "$libreoj_backup_gate_file"
    local unit
    for unit in "${libreoj_backup_active[@]}"; do
        if systemctl is-failed --quiet "$unit"; then
            printf 'Failed to restore %s after the backup\n' "$unit" >&2
            return 1
        fi
    done
}
libreoj_backup_finish() {
    libreoj_backup_restore
    [[ -z "$libreoj_backup_gnupg" ]] || rm -rf "$libreoj_backup_gnupg"
}
trap libreoj_backup_finish EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
systemd-run --quiet --no-block --collect --unit="$libreoj_backup_gate" --property=Type=oneshot \
    --property=TimeoutStartSec=infinity --property="Before=${libreoj_backup_units[*]}" \
    /usr/bin/flock --shared "$libreoj_backup_gate_file" /usr/bin/true
while [[ "$(systemctl show "$libreoj_backup_gate" --property=ActiveState --value)" != activating ]]; do
    libreoj_backup_pending="$(systemctl list-jobs --no-legend --no-pager --plain "$libreoj_backup_gate")"
    [[ -n "$libreoj_backup_pending" ]] || { printf 'Could not establish the backup ordering unit\n' >&2; exit 1; }
    sleep 0.2
done
# Do not pull in requirements that the operator deliberately stopped. Normal Before=/After= ordering
# is retained. try-restart also respects a service stopped between the snapshot and this transaction.
if ((${#libreoj_backup_active[@]})); then
    systemctl try-restart --no-block --job-mode=ignore-requirements "${libreoj_backup_active[@]}"
fi
if ((${#libreoj_backup_masked[@]})); then systemctl stop "${libreoj_backup_masked[@]}"; fi
while true; do
    libreoj_backup_states="$(systemctl show "${libreoj_backup_units[@]}" --property=ActiveState --value)"
    if [[ -n "$libreoj_backup_states" ]] && ! grep -qvE '^(inactive|failed|)$' <<<"$libreoj_backup_states"; then break; fi
    libreoj_backup_pending="$(systemctl list-jobs --no-legend --no-pager --plain "${libreoj_backup_units[@]}")"
    [[ -n "$libreoj_backup_pending" ]] || { printf 'Could not quiesce every LLMOJ service\n' >&2; exit 1; }
    sleep 0.2
done
[[ "$(systemctl show "$libreoj_backup_gate" --property=ActiveState --value)" == activating ]] || {
    printf 'The backup ordering unit did not hold the services\n' >&2
    exit 1
}
libreoj_backup_archive() {
    tar --numeric-owner -cz \
     --exclude='data/judge' --exclude='data/tmp' --exclude='data/nginx' --exclude='data/ai-generated' \
     -C "$libreoj_backup_root" config data deploy
}
if [[ -n "$libreoj_backup_encrypt_to" ]]; then
    # Encrypted as it's written: no unencrypted copy is ever on disk
    libreoj_backup_archive | gpg --homedir "$libreoj_backup_gnupg" --batch --quiet --trust-model always \
        --recipient-file "$libreoj_backup_encrypt_to" --encrypt --output "$libreoj_backup_file.partial"
else
    libreoj_backup_archive > "$libreoj_backup_file.partial"
fi
mv "$libreoj_backup_file.partial" "$libreoj_backup_file"
# By file name, so that `sha256sum -c` works wherever the two files are copied
(cd "$libreoj_backup_root/backups" && sha256sum "$(basename "$libreoj_backup_file")") > "$libreoj_backup_file.sha256"
# The site is back before the backup is copied anywhere, and other maintenance may start
libreoj_backup_restore
exec 9>&-
printf 'Backup: %s\n' "$libreoj_backup_file"
if [[ -n "$libreoj_backup_copy_to" ]]; then
    if rsync --times --chmod=F600 "$libreoj_backup_file" "$libreoj_backup_file.sha256" "${libreoj_backup_copy_to%/}/"; then
        printf 'Copied to %s\n' "$libreoj_backup_copy_to"
    else
        printf 'The backup was made, but copying it to %s failed\n' "$libreoj_backup_copy_to" >&2
        exit 3
    fi
fi
if ((libreoj_backup_keep > 0)); then
    # Newest first: the names sort by their UTC time
    mapfile -t libreoj_backup_old < <(find "$libreoj_backup_root/backups" -maxdepth 1 -type f \
        \( -name 'libreoj-*.tar.gz' -o -name 'libreoj-*.tar.gz.gpg' \) -printf '%f\n' | sort -r | tail -n "+$((libreoj_backup_keep + 1))")
    for libreoj_backup_name in "${libreoj_backup_old[@]}"; do
        rm -f -- "$libreoj_backup_root/backups/$libreoj_backup_name" "$libreoj_backup_root/backups/$libreoj_backup_name.sha256"
        printf 'Deleted the older backup %s\n' "$libreoj_backup_name"
    done
fi
printf 'To check that it can be restored: sudo bash %s/deploy/verify-backup.sh --strict %s\n' "$libreoj_backup_root" "$libreoj_backup_file"
