#!/usr/bin/env python3
"""Run deploy/backup.sh against a temporary instance with a substitute systemctl.

No system service or host setting is touched: systemctl and install are shell functions,
and the maintenance lock lives in the temporary directory.
"""
import fcntl
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

DEPLOY = Path(__file__).resolve().parents[1]
ALL = ["libreoj.target", "libreoj-nginx.service", "libreoj-judge.service", "libreoj-backend.service",
       "libreoj-minio.service", "libreoj-redis.service", "libreoj-mariadb.service"]
WEB = [unit for unit in ALL if unit != "libreoj-judge.service"]


class Backup(unittest.TestCase):
    def run_backup(self, installed, active, fail="", hold_lock=False, arguments=(), prepare=None, inspect=None, masked=(), stop_during=""):
        source = (DEPLOY / "backup.sh").read_text()
        root_check = 'if [ "$EUID" -ne 0 ]; then exec sudo bash "$0" "${libreoj_backup_args[@]}"; fi\n'
        self.assertIn(root_check, source)
        with tempfile.TemporaryDirectory(prefix="llmoj-backup-") as temporary:
            directory = Path(temporary)
            root = directory / "instance"
            for name in ("config", "data/mariadb", "data/judge", "deploy"):
                (root / name).mkdir(parents=True)
            (root / "config/backend.yaml").write_text("synthetic: true\n")
            (root / "data/mariadb/table").write_text("rows")
            (root / "data/judge/cache").write_text("excluded")
            if prepare:
                prepare(directory, root)
            lock_directory = directory / "run-lock"
            script = source.replace(root_check, "").replace("/run/libreoj-installer", str(lock_directory))
            trace = directory / "calls.txt"
            state = directory / "units"
            state.mkdir()
            for unit in active:
                (state / (unit + ".active")).touch()
            prelude = r'''
systemd-run() {
    printf 'systemd-run %s\n' "$*" >> "$FLOW_TRACE"
    local arg
    for arg in "$@"; do
        case "$arg" in --unit=*) printf '%s' "${arg#--unit=}" > "$FLOW_STATE/gate";; esac
    done
    printf '%s' "${@: -2:1}" > "$FLOW_STATE/lock"
}
systemctl() {
    printf 'systemctl %s\n' "$*" >> "$FLOW_TRACE"
    local op="$1" unit arg property gate="" lock=""
    shift
    [[ ! -f "$FLOW_STATE/gate" ]] || gate=$(cat "$FLOW_STATE/gate")
    case "$op" in
        show)
            for arg in "$@"; do
                case "$arg" in --property=*) property=${arg#--property=};; esac
            done
            for unit in "$@"; do
                [[ "$unit" == --* ]] && continue
                case "$property" in
                    FragmentPath) [[ " $FLOW_INSTALLED " != *" $unit "* ]] || echo "/etc/systemd/system/$unit" ;;
                    UnitFileState) if [[ " $FLOW_MASKED " == *" $unit "* ]]; then echo masked; else echo enabled; fi ;;
                    ActiveState)
                        if [[ "$unit" == "$gate" ]]; then echo activating
                        elif [[ -e "$FLOW_STATE/$unit.active" ]]; then echo active
                        else echo inactive; fi ;;
                esac
            done ;;
        is-active) [[ -e "$FLOW_STATE/${*: -1}.active" ]]; return ;;
        is-failed) return 1 ;;
        try-restart)
            [[ -n "$gate" && " $* " == *" --job-mode=ignore-requirements "* ]] || return 1
            for unit in "$@"; do
                [[ -f "$FLOW_STATE/$unit.active" ]] || continue
                mv "$FLOW_STATE/$unit.active" "$FLOW_STATE/$unit.pending"
            done ;;
        list-jobs)
            if [[ -f "$FLOW_STATE/lock" ]]; then
                lock=$(cat "$FLOW_STATE/lock")
                if flock -n -s "$lock" true; then
                    for unit in $FLOW_INSTALLED; do
                        if [[ -f "$FLOW_STATE/$unit.pending" ]]; then
                            printf 'starting %s\n' "$unit" >> "$FLOW_TRACE"
                            mv "$FLOW_STATE/$unit.pending" "$FLOW_STATE/$unit.active"
                        fi
                    done
                else
                    for unit in $FLOW_INSTALLED; do
                        [[ ! -f "$FLOW_STATE/$unit.pending" ]] || echo "42 $unit start waiting"
                    done
                fi
            fi ;;
        stop)
            for unit in "$@"; do
                rm -f "$FLOW_STATE/$unit.active" "$FLOW_STATE/$unit.pending"
                if [[ "$unit" == libreoj.target ]]; then
                    for unit in $FLOW_INSTALLED; do rm -f "$FLOW_STATE/$unit.active" "$FLOW_STATE/$unit.pending"; done
                fi
            done ;;
        start)
            for unit in "$@"; do
                if [[ "$unit" == libreoj.target ]]; then
                    for unit in $FLOW_INSTALLED; do
                        printf 'starting %s\n' "$unit" >> "$FLOW_TRACE"
                        touch "$FLOW_STATE/$unit.active"
                    done
                else
                    printf 'starting %s\n' "$unit" >> "$FLOW_TRACE"
                    touch "$FLOW_STATE/$unit.active"
                fi
            done ;;
        *) return 1 ;;
    esac
    return 0
}
install() { mkdir -p "${@: -1}"; }
tar() {
    local unit
    for unit in $FLOW_INSTALLED; do
        [[ "$unit" == libreoj.target || ! -e "$FLOW_STATE/$unit.active" ]] || return 11
    done
    [[ -z "$FLOW_STOP" ]] || systemctl stop "$FLOW_STOP"
    case "$FLOW_FAIL" in tar) return 2 ;; signal) kill -TERM "$$"; return 143 ;; esac
    command tar "$@"
}
'''
            lock_file = None
            if hold_lock:
                lock_directory.mkdir()
                lock_file = open(lock_directory / "lock", "w")
                fcntl.flock(lock_file, fcntl.LOCK_EX)
            try:
                result = subprocess.run(
                    ["/bin/bash", "-c", prelude + script, "backup.sh", "--prefix", str(root),
                     *[str(argument).replace("{directory}", str(directory)) for argument in arguments]],
                    env={**os.environ, "FLOW_TRACE": str(trace), "FLOW_FAIL": fail,
                         "FLOW_INSTALLED": " ".join(installed), "FLOW_STATE": str(state),
                         "FLOW_MASKED": " ".join(masked), "FLOW_STOP": stop_during},
                    capture_output=True, text=True, timeout=30)
            finally:
                if lock_file:
                    lock_file.close()
            calls = trace.read_text().splitlines() if trace.exists() else []
            backups = sorted(path.name for path in (root / "backups").glob("*")) if (root / "backups").exists() else []
            if inspect:
                inspect(directory, root)
            self.final_active = {p.stem for p in state.glob("*.active")}
            return result, calls, backups

    def actions(self, calls):
        return [call for call in calls if call.startswith(("systemctl stop", "systemctl start", "systemctl try-restart"))]

    def test_web_installation_never_touches_the_missing_judge_and_restores_its_services(self):
        result, calls, backups = self.run_backup(WEB, WEB)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(any("libreoj-judge" in call for call in self.actions(calls)))
        services = " ".join(unit for unit in WEB if unit.endswith(".service"))
        self.assertEqual(self.actions(calls), [f"systemctl try-restart --no-block --job-mode=ignore-requirements {services}"])
        self.assertEqual(self.final_active, set(WEB))
        self.assertEqual(len(backups), 2)
        self.assertIn('/deploy/verify-backup.sh ', result.stdout)
        self.assertTrue(backups[0].endswith(".tar.gz") and backups[1].endswith(".tar.gz.sha256"))

    def test_a_stopped_instance_stays_stopped(self):
        result, calls, backups = self.run_backup(ALL, [])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(any(call.startswith("systemctl start") for call in calls))
        self.assertNotIn("systemctl stop libreoj.target", calls)
        self.assertEqual(len(backups), 2)

    def test_only_previously_running_services_are_started_again(self):
        active = [unit for unit in ALL if unit not in ("libreoj.target", "libreoj-judge.service")]
        result, calls, _ = self.run_backup(ALL, active)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.final_active, set(active))
        self.assertEqual([call for call in calls if call.startswith("starting ")], ["starting " + unit for unit in active])

    def test_active_target_never_pulls_an_intentionally_stopped_or_masked_service(self):
        for installed, offline, masked in ((ALL, "libreoj-judge.service", ()), (WEB, "libreoj-nginx.service", ()),
                                           (ALL, "libreoj-judge.service", ("libreoj-judge.service",))):
            active = set(installed) - {offline}
            with self.subTest(offline=offline, masked=masked):
                result, calls, _ = self.run_backup(installed, active, masked=masked)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.final_active, active)
                self.assertNotIn("starting " + offline, calls)
                self.assertFalse(any("libreoj.target" in c for c in self.actions(calls)))

    def test_a_stop_while_the_archive_is_open_cancels_the_pending_start(self):
        result, calls, _ = self.run_backup(ALL, ALL, stop_during="libreoj-judge.service")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("systemctl stop libreoj-judge.service", calls)
        self.assertNotIn("starting libreoj-judge.service", calls)
        self.assertEqual(self.final_active, set(ALL) - {"libreoj-judge.service"})

    def test_failed_and_interrupted_archives_restore_only_previously_running_services(self):
        active = set(ALL) - {"libreoj-nginx.service"}
        for failure in ("tar", "signal"):
            with self.subTest(failure=failure):
                result, calls, backups = self.run_backup(ALL, active, fail=failure)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(self.final_active, active)
                self.assertNotIn("starting libreoj-nginx.service", calls)
                self.assertFalse(any(name.endswith(".tar.gz") for name in backups))

    def test_concurrent_maintenance_is_refused_before_stopping_anything(self):
        result, calls, backups = self.run_backup(ALL, ALL, hold_lock=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Another installation, upgrade or maintenance task is running", result.stderr)
        self.assertEqual(calls, [])
        self.assertEqual(backups, [])


    def test_keep_deletes_only_the_oldest_backups_after_a_successful_backup(self):
        def prepare(directory, root):
            (root / "backups").mkdir()
            for stamp in ("20240101T000000Z", "20250101T000000Z", "20260101T000000Z"):
                (root / f"backups/libreoj-{stamp}.tar.gz").write_text("old")
                (root / f"backups/libreoj-{stamp}.tar.gz.sha256").write_text("old")
            (root / "backups/upgrade").mkdir()
        result, _, backups = self.run_backup(ALL, ALL, arguments=("--keep", "2"), prepare=prepare)
        self.assertEqual(result.returncode, 0, result.stderr)
        archives = [name for name in backups if name.endswith(".tar.gz")]
        self.assertEqual(len(archives), 2)
        self.assertIn("libreoj-20260101T000000Z.tar.gz", archives)
        self.assertNotIn("libreoj-20240101T000000Z.tar.gz.sha256", backups)
        self.assertIn("upgrade", backups, "upgrade backups are never touched")
        self.assertIn("Deleted the older backup libreoj-20250101T000000Z.tar.gz", result.stdout)
        for invalid in ("x", "-1", "99999"):
            result, calls, _ = self.run_backup(ALL, ALL, arguments=("--keep", invalid))
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(calls, [])

    def test_copy_to_a_directory_with_a_checksum_that_checks_there(self):
        result, _, backups = self.run_backup(ALL, ALL, arguments=("--copy-to", "{directory}/offsite/"),
                                             prepare=lambda directory, root: (directory / "offsite").mkdir(),
                                             inspect=lambda directory, root: self.copied.extend(
                                                 [sorted(p.name for p in (directory / "offsite").iterdir()),
                                                  subprocess.run(["sha256sum", "-c", "--quiet", *[p.name for p in (directory / "offsite").glob("*.sha256")]],
                                                                 cwd=directory / "offsite").returncode]))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.copied[0], backups)
        self.assertEqual(self.copied[1], 0)

    def setUp(self):
        self.copied = []

    def test_encrypted_backups_never_exist_unencrypted_and_need_the_private_key(self):
        def prepare(directory, root):
            home = directory / "gnupg"
            home.mkdir(mode=0o700)
            subprocess.run(["gpg", "--homedir", str(home), "--batch", "--passphrase", "", "--quick-gen-key",
                            "LLMOJ backup test <backup@example.invalid>", "future-default", "default", "never"],
                           check=True, capture_output=True)
            exported = subprocess.run(["gpg", "--homedir", str(home), "--armor", "--export"], check=True, capture_output=True)
            (directory / "backup-key.asc").write_bytes(exported.stdout)
            (directory / "not-a-key.asc").write_text("not a key")

        def inspect(directory, root):
            for archive in (root / "backups").glob("*.gpg"):
                decrypted = subprocess.run(["gpg", "--homedir", str(directory / "gnupg"), "--batch", "--decrypt", str(archive)],
                                           capture_output=True)
                listing = subprocess.run(["tar", "-tz"], input=decrypted.stdout, capture_output=True)
                self.copied.append(listing.stdout.decode())
        result, calls, backups = self.run_backup(ALL, ALL, arguments=("--encrypt-to", "{directory}/backup-key.asc"),
                                                 prepare=prepare, inspect=inspect)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(backups), 2)
        self.assertTrue(backups[0].endswith(".tar.gz.gpg") and backups[1].endswith(".tar.gz.gpg.sha256"), backups)
        self.assertIn("config/backend.yaml", self.copied[0])
        self.assertNotIn("data/judge/cache", self.copied[0])
        # A file that isn't a usable public key is refused before anything is stopped
        result, calls, backups = self.run_backup(ALL, ALL, arguments=("--encrypt-to", "{directory}/not-a-key.asc"), prepare=prepare)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("not an OpenPGP public key", result.stderr)
        self.assertEqual(calls, [])
        self.assertEqual(backups, [])


if __name__ == "__main__":
    unittest.main()
