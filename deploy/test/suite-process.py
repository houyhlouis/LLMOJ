"""Own one Linux test process tree, including workers orphaned by a crashing coordinator."""
import ctypes
import errno
import fcntl
from itertools import count
import json
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import time


class CleanupError(OSError):
    """The supervisor could not confirm that all test processes exited."""


def kill(pid):
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


WAITABLE = os.WEXITED | os.WNOHANG | os.WNOWAIT


def reap_without_procfs(anchor):
    # waitid(P_PID) returns ECHILD for every process we do not own, and None for a
    # live direct child. Only signal a verified, unreaped child. Search near the leader
    # and from the bottom in case the PID allocator wrapped. Stop as soon as one exits.
    for offset in count(1):
        if offset % 128 == 1:
            try:
                if os.waitid(os.P_ALL, 0, WAITABLE):
                    return anchor  # An adopted child is ready for the caller to reap.
            except ChildProcessError:
                return anchor
        for candidate in (anchor + offset, offset):
            try:
                os.waitid(os.P_PID, candidate, WAITABLE)
            except ChildProcessError:
                continue
            kill(candidate)
            os.waitpid(candidate, 0)
            return candidate


def reap_descendants(anchor):
    children = Path(f"/proc/self/task/{os.getpid()}/children")
    while True:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return
        if pid:
            continue
        # The original group has been killed. A child which created a new session is now
        # ours, as are its children once it exits. An unreaped direct child's PID cannot be reused.
        try:
            adopted = children.read_text().split()
        except (FileNotFoundError, NotADirectoryError, PermissionError):
            adopted = []
        if adopted:
            for child in adopted:
                kill(int(child))
        else:
            anchor = reap_without_procfs(anchor)
        time.sleep(0.005)


def supervise(directory, owner, command, state):
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
        number = ctypes.get_errno()
        raise OSError(number, os.strerror(number))

    received = None

    def interrupt(signum, _frame):
        nonlocal received
        received = signal.Signals(signum).name

    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, interrupt)

    stop = directory / "stop"
    try:
        owner_fd = os.pidfd_open(owner)
    except (AttributeError, OSError):
        owner_fd = None
    poller = select.poll()
    if owner_fd is not None:
        poller.register(owner_fd, select.POLLIN)

    def cancelled():
        if received:
            return received
        if owner_fd is not None:
            if poller.poll(0):
                return "runner exited"
        else:
            try:
                os.kill(owner, 0)
            except ProcessLookupError:
                return "runner exited"
            except PermissionError:
                pass
        try:
            return stop.read_text().strip()
        except FileNotFoundError:
            return None if directory.is_dir() else "runner exited"

    try:
        state.write("ready\n")
        state.flush()
        reason = cancelled()
        if reason:
            return {"cancelled": reason}
        env = os.environ.copy()
        if env.get("LLMOJ_NODE_TEST_EVENTS") == str(directory / "events.jsonl"):
            env["LLMOJ_NODE_TEST_PARENT"] = str(os.getpid())
        child = subprocess.Popen(command, env=env, start_new_session=True)
        try:
            # Leave even an exited leader waitable until killpg: its PID/group cannot be recycled.
            while not os.waitid(os.P_PID, child.pid, WAITABLE):
                reason = cancelled()
                if reason:
                    break
                time.sleep(0.02)
        finally:
            try:
                kill(-child.pid)
                code = child.wait()
                reap_descendants(child.pid)
            except OSError as error:
                raise CleanupError(error.errno, error.strerror) from error
        return {"status": code if code >= 0 else None, "signal": signal.Signals(-code).name if code < 0 else None,
                "cancelled": reason}
    finally:
        if owner_fd is not None:
            os.close(owner_fd)


if __name__ == "__main__":
    if sys.argv[1] == "--join":
        # A systemd/sudo launcher exited early. The lock is released on normal exit and on death.
        with Path(sys.argv[2]).open("rb") as state:
            fcntl.flock(state, fcntl.LOCK_SH)
        sys.exit(0)
    directory = Path(sys.argv[1])
    # The runner creates this private file. A delayed service cannot start after its run was removed.
    with (directory / "process.json").open("r+", encoding="utf-8") as state:
        fcntl.flock(state, fcntl.LOCK_EX)
        try:
            outcome = supervise(directory, int(sys.argv[2]), sys.argv[3:], state)
        except OSError as error:
            outcome = {"error": str(error), "code": errno.errorcode.get(error.errno, "EIO")}
            if isinstance(error, CleanupError):
                outcome["cleanupConfirmed"] = False
        state.write(json.dumps(outcome) + "\n")
        state.flush()
    # Preserve the result for sudo/systemd-run too. The runner reads the exact exit status or signal.
    sys.exit(outcome.get("status") if outcome.get("status") is not None else 1)
