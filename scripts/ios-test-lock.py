#!/usr/bin/env python3
"""Run one command under an exclusive, host-wide iOS lease.

Every exclusive iOS resource on this Mac is leased here: each test lane's
simulator (scripts/tron-ios-test, the profiler, the Gateway E2E harness), the
remembered Development simulator (scripts/tron-ios-simulator) and each physical
device (scripts/tron-ios-device). The lease is taken without waiting; a
contended one exits 73 naming its holder (with --worktree, its worktree), PID
and start time. The lease is a flock, so the kernel drops it when the holder and
the command tree it started have ended: a killed holder leaves no stale lease,
only stale metadata the next holder overwrites.

With --marker, the holder owns the lane's simulator for the whole command: it
records the intent that will keep or release the simulator in the lease
metadata, and when the command ends - after success, failure, timeout or a
signal - it releases the simulator unless the lease was taken with --keep-booted. A release that
fails is reported; it never replaces the command's own exit status.

The command runs in its own process group, and the holder passes it the lease's
own descriptor, so the lease and the simulator live exactly as long as the
command tree: a signal reaches the whole tree, the release waits for it to end,
and a holder killed outright leaves an orphan the sweep cannot mistake for an
idle lane.

With --host-slot, the holder is also admitted host-wide before its command
starts: the kernel's memory pressure level (`kern.memorystatus_vm_pressure_level`),
the one the Gateway's `hostAdmission()` reads, is normal, and swap in use has not
grown since the last admission while that admitted job still runs. There
is no job count; one heavy task may run several simulators admitted this way. A
job that is not admitted waits, rereading the host and printing the reading and
the holders every HOST_SLOT_REPORT_SECONDS, instead of failing. An unreadable
level or swap admits. Each admitted job registers itself as one flocked file in
the host slot directory, so a holder that was killed or crashed leaves the
registry as soon as the command tree it started has ended; the next admission
removes its file. The lane's lease is taken first (a busy lane still fails at
once with 73), then admission, in that order for every caller, so two jobs can
never wait on each other. `--list-host-slots` prints the holders without being
admitted.

A command that inherits a lease (`TRON_IOS_TEST_LOCK_HELD`) takes none of its
own, so it proves with --verify-inherited that the inherited lease is the one
of the lane it names before it touches that lane; every lane tool - the runner,
the profiler and the Gateway E2E harness - refuses here, with one exit status
and one message, rather than run on a lane it does not hold (T-3).

With --remove-empty-lane (`clean`), the holder removes the lane's directory
when the command ends, if the lease file is all it still holds: only the holder
can, because it holds the lease until the command tree has ended. Since a
holder (or the sweep reclaiming an abandoned lane) can unlink the lease file and
remove its directory, a lease counts as taken only when the file locked is
still the one --lock names; otherwise - and when the directory goes before the
lease file is opened - the take fails as contended.
"""

from __future__ import annotations

import argparse
import fcntl
import functools
import importlib.util
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time
import uuid
from typing import Any, Callable, IO

LOCKED_EXIT = 73
INHERITED_LEASE_EXIT = 74
SIMULATOR_TIMEOUT_SECONDS = 120.0
COMMAND_TREE_GRACE_SECONDS = 30.0
SIMULATOR = Path(__file__).resolve().parent / "ios-test-simulator.py"
HOST_SLOT_DIRECTORY_NAME = "ios-host-slots"
HOST_SLOT_POLL_SECONDS = 0.5
HOST_SLOT_REPORT_SECONDS = 30.0
HOST_SLOT_COMMAND_CHARACTERS = 160


def write_metadata(handle: IO[str], metadata: dict[str, object]) -> None:
    handle.seek(0)
    handle.truncate()
    json.dump(metadata, handle, sort_keys=True)
    handle.write("\n")
    handle.flush()


def process_exists(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def describe_holder(text: str) -> str:
    """Who holds a contended lease, from the metadata its holder wrote."""
    try:
        metadata = json.loads(text)
    except ValueError:
        return text or "unknown owner"
    if not isinstance(metadata, dict):
        return text
    parts: list[str] = []
    worktree = metadata.get("worktree")
    if isinstance(worktree, str):
        parts.append(f"worktree {worktree}")
    pid = metadata.get("pid")
    if isinstance(pid, int):
        parts.append(f"PID {pid}" if process_exists(pid) else f"PID {pid}, which has exited while the command it started still runs")
    started = metadata.get("started_at_epoch_seconds")
    if isinstance(started, int):
        parts.append("started " + time.strftime("%Y-%m-%d %H:%M:%S %Z", time.localtime(started)))
    command = metadata.get("command")
    if isinstance(command, str):
        parts.append(f"command {command}")
    return ", ".join(parts) or text


def host_slot_directory() -> Path:
    state = os.environ.get("TRON_IOS_SIMULATOR_STATE_DIR") or str(Path.home() / ".tron/internal/run")
    return Path(state) / HOST_SLOT_DIRECTORY_NAME


@functools.cache
def simulator_module() -> Any:
    specification = importlib.util.spec_from_file_location("ios_test_simulator", SIMULATOR)
    assert specification is not None and specification.loader is not None
    module = importlib.util.module_from_spec(specification)
    specification.loader.exec_module(module)
    return module


def read_host_memory() -> tuple[str | None, int | None]:
    """The kernel's memory pressure level and swap in use; None for either reader that is unavailable."""
    simulator = simulator_module()
    level = simulator.run_reader(simulator.sysctl_reader(), ["-n", "kern.memorystatus_vm_pressure_level"])
    pressure = {"1": "normal", "2": "warn", "4": "critical"}.get((level or "").strip())
    swap_text = simulator.run_reader(simulator.sysctl_reader(), ["-n", "vm.swapusage"])
    return pressure, simulator.parse_swap_used_bytes(swap_text) if swap_text is not None else None


def held_slot_files() -> list[tuple[Path, str]]:
    """Each registered holder's file and the metadata it wrote, without being admitted.

    A shared, non-blocking probe: a file whose flock is free belongs to no live job.
    """
    holders: list[tuple[Path, str]] = []
    directory = host_slot_directory()
    for path in sorted([*directory.glob("holder-*.lock"), *directory.glob("slot-*.lock")]):
        try:
            handle = path.open("r", encoding="utf-8")
        except OSError:
            continue
        with handle:
            try:
                fcntl.flock(handle.fileno(), fcntl.LOCK_SH | fcntl.LOCK_NB)
            except BlockingIOError:
                holders.append((path, handle.read().strip()))
                continue
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
    return holders


def read_slot_holders() -> list[str]:
    """Who holds an admitted host-wide simulator job."""
    return [describe_holder(text) for _, text in held_slot_files()]


def format_slots(holders: list[str]) -> str:
    return "\n".join(f"  {holder}" for holder in holders) or "  none"


def describe_memory(pressure: str | None, swap: int | None, baseline: int | None) -> str:
    parts = [f"pressure {pressure or 'unreadable'}"]
    if swap is not None:
        parts.append(f"swap in use {simulator_module().human_size(swap)}")
    if baseline is not None:
        parts.append(f"{simulator_module().human_size(baseline)} at the last admission")
    return ", ".join(parts)


def admit(directory: Path) -> tuple[IO[str] | None, str]:
    """Register this job if host memory admits it; under the admission lock, so admissions serialize."""
    with (directory / "admission.lock").open("a+", encoding="utf-8") as admission:
        fcntl.flock(admission.fileno(), fcntl.LOCK_EX)
        held = {path for path, _ in held_slot_files()}
        for path in [*directory.glob("holder-*.lock"), *directory.glob("slot-*.lock")]:
            if path not in held:
                path.unlink(missing_ok=True)
        pressure, swap = read_host_memory()
        baseline: int | None = None
        if held:
            try:
                recorded = json.loads((directory / "admission.json").read_text(encoding="utf-8")).get("swap_used_bytes")
            except (OSError, ValueError, AttributeError):
                recorded = None
            baseline = recorded if isinstance(recorded, int) else None
        reading = describe_memory(pressure, swap, baseline)
        if pressure not in (None, "normal") or (swap is not None and baseline is not None and swap > baseline):
            return None, reading
        handle = (directory / f"holder-{os.getpid()}-{uuid.uuid4().hex[:8]}.lock").open("x", encoding="utf-8")
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        (directory / "admission.json").write_text(json.dumps({"swap_used_bytes": swap}) + "\n", encoding="utf-8")
        return handle, reading


def take_host_slot(interrupted: Callable[[], bool], resource: str, wait_seconds: float | None = None) -> IO[str] | None:
    """Wait until host memory admits this job and register it; None if a signal or the bound ended the wait."""
    directory = host_slot_directory()
    directory.mkdir(parents=True, exist_ok=True)
    os.chmod(directory, 0o700)
    began = time.monotonic()
    next_report = began
    while not interrupted():
        handle, reading = admit(directory)
        if handle is not None:
            if time.monotonic() - began >= HOST_SLOT_POLL_SECONDS:
                print(f"{resource}: admitted after waiting {time.monotonic() - began:.0f}s ({reading})", file=sys.stderr, flush=True)
            return handle
        now = time.monotonic()
        if now >= next_report:
            print(
                f"{resource}: host memory admits no new simulator job ({reading}); "
                f"waited {now - began:.0f}s. Holders:\n{format_slots(read_slot_holders())}",
                file=sys.stderr, flush=True,
            )
            next_report = now + HOST_SLOT_REPORT_SECONDS
        if wait_seconds is not None and now - began >= wait_seconds:
            print(f"{resource}: host slot wait expired; deferred", file=sys.stderr, flush=True)
            return None
        time.sleep(HOST_SLOT_POLL_SECONDS if wait_seconds is None else min(HOST_SLOT_POLL_SECONDS, max(0, wait_seconds - (now - began))))
    return None


def process_group_exists(process_group: int) -> bool:
    """Whether any process is still in this command's process group."""
    try:
        os.killpg(process_group, 0)
    except (ProcessLookupError, PermissionError):
        return False
    return True


def wait_for_command_tree(process_group: int, grace_seconds: float = COMMAND_TREE_GRACE_SECONDS) -> bool:
    """Wait for a signalled command's whole process group to end, bounded.

    The shell the holder starts dies at once on a signal, while the process
    owner below it - which bounds and kills the xcodebuild it runs in its own
    session - needs a moment to stop the test. Releasing the simulator before
    that moment would shut it down under a live test, so the release waits here.
    """
    deadline = time.monotonic() + grace_seconds
    while time.monotonic() < deadline:
        if not process_group_exists(process_group):
            return True
        time.sleep(0.05)
    return not process_group_exists(process_group)


def simulator_booted(marker: Path, development_state: Path) -> bool | None:
    """Whether the lane's simulator was already booted when this lease began.

    True means the lease found it booted under an earlier lease (a keep-booted
    lane), so this command did not boot it. None means the state could not be
    read; the lease is still taken.
    """
    command = [
        sys.executable, str(SIMULATOR), "state",
        "--marker", str(marker), "--development-state", str(development_state),
    ]
    try:
        completed = subprocess.run(
            command,
            check=False,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=SIMULATOR_TIMEOUT_SECONDS,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if completed.returncode != 0:
        return None
    state = completed.stdout.strip()
    if state == "Booted":
        return True
    if state in ("Shutdown", "missing", "not-provisioned"):
        return False
    return None


def release_simulator(marker: Path, development_state: Path) -> None:
    """Shut down the lane's simulator; report a failure instead of raising."""
    command = [
        sys.executable, str(SIMULATOR), "shutdown",
        "--marker", str(marker), "--development-state", str(development_state),
    ]
    try:
        completed = subprocess.run(
            command,
            check=False,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=SIMULATOR_TIMEOUT_SECONDS,
        )
    except (OSError, subprocess.SubprocessError) as error:
        print(f"warning: could not release the iOS test simulator: {error}", file=sys.stderr)
        return
    if completed.returncode != 0:
        detail = (completed.stderr or completed.stdout or "shutdown failed").strip()
        print(f"warning: could not release the iOS test simulator: {detail}", file=sys.stderr)


def verify_inherited(lock: Path, lane: str) -> int:
    """Exit 0 if the lease this process inherited is `lock`, the lease of `lane`.

    Compared as files, not as spellings: a lock reached through a trailing
    slash, `./`, `//` or a symlink is still the lease that covers this lane.
    """
    inherited = os.environ.get("TRON_IOS_TEST_LEASE_LOCK") or ""
    try:
        covered = bool(inherited) and os.path.samefile(inherited, lock)
    except OSError:
        covered = False
    if covered:
        return 0
    print(
        f"error: this command names lane {lane}, whose lease is {lock}, but the inherited iOS test lease "
        f"covers {inherited or 'no lane'}; refusing to run on a lane this process does not hold",
        file=sys.stderr,
    )
    return INHERITED_LEASE_EXIT


def locked_file_is_named(lock: Path, handle: IO[str]) -> bool:
    """Whether the file this holder locked is still the one `lock` names.

    A holder that removes a lane (`--remove-empty-lane`, `lane-remove`, the
    sweep reclaiming an abandoned lane) unlinks the lease file while it holds
    it. A command that opened the file just before that locks the unlinked
    file once the remover lets go, while a command that recreated the file
    holds the lane's real lease: the lock is then no lease at all. `ios-test-simulator.py` checks its own takes the same
    way.
    """
    try:
        named = os.stat(lock)
    except FileNotFoundError:
        return False
    held = os.fstat(handle.fileno())
    return (held.st_dev, held.st_ino) == (named.st_dev, named.st_ino)


def lease_file_lost(resource: str, lock: Path) -> int:
    """Refuse a take whose lease file another holder removed or replaced."""
    print(
        f"error: {resource} is already leased (its lease file {lock} "
        "was removed or replaced while this command took it)",
        file=sys.stderr,
    )
    return LOCKED_EXIT


def remove_empty_lane(lock: Path, handle: IO[str]) -> None:
    """Remove the lane directory `clean` emptied, while its lease is still held.

    Only a directory whose one entry is this holder's own lease file goes: any
    other file, or a lane nested inside it, keeps it. The lease file is unlinked
    only while it is still the file this holder locked - a lease file a command
    starting in the lane created in its place is that command's - and a command
    that creates a new one between the unlink and the rmdir keeps the directory,
    because the rmdir then fails on a directory that is no longer empty.
    """
    directory = lock.parent
    try:
        if os.listdir(directory) != [lock.name]:
            return
        held, named = os.fstat(handle.fileno()), os.lstat(lock)
        if (held.st_dev, held.st_ino) != (named.st_dev, named.st_ino):
            return
        lock.unlink()
        directory.rmdir()
    except OSError:
        return


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--lock", type=Path)
    parser.add_argument("--marker", type=Path)
    parser.add_argument("--rebuild-lock", type=Path, help="also exclude Mac replacement for a physical iOS install")
    parser.add_argument("--development-state", type=Path)
    parser.add_argument("--keep-booted", action="store_true")
    parser.add_argument("--resource", default="iOS test simulator", help="what the lease protects, named when it is contended")
    parser.add_argument("--worktree", help="the worktree whose command holds the lease, named when it is contended")
    parser.add_argument("--host-slot", action="store_true",
                        help="also wait until host memory admits this simulator job, and register it, before the command starts")
    parser.add_argument("--host-slot-wait-seconds", type=float,
                        help="bound host-slot acquisition only; exit 73 if unavailable (default: wait indefinitely)")
    parser.add_argument("--list-host-slots", action="store_true",
                        help="take nothing: print the admitted host-wide simulator jobs")
    parser.add_argument("--remove-empty-lane", action="store_true",
                        help="when the command ends, remove the lane directory if the lease file is all it holds")
    parser.add_argument("--verify-inherited", metavar="LANE",
                        help="take no lease: exit 0 if the inherited lease is --lock, else refuse (74) naming LANE")
    parser.add_argument("command", nargs=argparse.REMAINDER)
    arguments = parser.parse_args()
    if arguments.command[:1] == ["--"]:
        arguments.command = arguments.command[1:]
    if arguments.host_slot_wait_seconds is not None:
        import math
        if not math.isfinite(arguments.host_slot_wait_seconds) or arguments.host_slot_wait_seconds < 0 or not arguments.host_slot:
            parser.error("--host-slot-wait-seconds needs --host-slot and a finite nonnegative value")
    if arguments.list_host_slots:
        if arguments.command:
            parser.error("--list-host-slots takes no command")
        holders = read_slot_holders()
        print(f"Host-wide iOS simulator jobs ({len(holders)} admitted):")
        print(format_slots(holders))
        return 0
    if arguments.lock is None:
        parser.error("--lock is required")
    if arguments.verify_inherited is not None:
        if arguments.command:
            parser.error("--verify-inherited takes no command")
        return verify_inherited(arguments.lock, arguments.verify_inherited)
    if arguments.marker is not None and arguments.development_state is None:
        parser.error("--development-state is required with --marker")
    if not arguments.command:
        parser.error("a command is required after --")

    try:
        arguments.lock.parent.mkdir(parents=True, exist_ok=True)
        os.chmod(arguments.lock.parent, 0o700)
        lease = arguments.lock.open("a+", encoding="utf-8")
    except FileNotFoundError:
        return lease_file_lost(arguments.resource, arguments.lock)
    with lease as handle:
        process: subprocess.Popen[bytes] | None = None
        interrupted: int | None = None
        held = False
        slot: IO[str] | None = None
        rebuild_owner = None

        def forward(signum: int, _frame: object) -> None:
            nonlocal interrupted
            interrupted = signum
            if process is not None and process.poll() is None:
                try:
                    os.killpg(process.pid, signum)
                except (ProcessLookupError, PermissionError):
                    pass

        previous = {
            signum: signal.signal(signum, forward)
            for signum in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)
        }
        try:
            try:
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                handle.seek(0)
                owner = describe_holder(handle.read().strip())
                print(f"error: {arguments.resource} is already leased ({owner})", file=sys.stderr)
                return LOCKED_EXIT
            if not locked_file_is_named(arguments.lock, handle):
                return lease_file_lost(arguments.resource, arguments.lock)
            held = True
            if interrupted is not None:
                return 128 + interrupted

            metadata: dict[str, object] = {
                "schema": "tron.ios-test-lock.v1",
                "pid": os.getpid(),
                "started_at_epoch_seconds": int(time.time()),
                "command": arguments.command[1] if len(arguments.command) > 1 else arguments.command[0],
                "lock_path": str(arguments.lock.resolve()),
                "uid": os.getuid(),
            }
            if arguments.worktree is not None:
                metadata["worktree"] = arguments.worktree
            write_metadata(handle, metadata)
            if arguments.host_slot:
                metadata["waiting_for_host_slot"] = True
                write_metadata(handle, metadata)
                taken = take_host_slot(lambda: interrupted is not None, arguments.resource, arguments.host_slot_wait_seconds)
                if taken is None:
                    return 128 + interrupted if interrupted is not None else LOCKED_EXIT
                slot = taken
                write_metadata(slot, {
                    "schema": "tron.ios-host-slot.v2",
                    "pid": os.getpid(),
                    "started_at_epoch_seconds": int(time.time()),
                    "command": " ".join(os.path.basename(part) if index == 0 else part
                                        for index, part in enumerate(arguments.command))[:HOST_SLOT_COMMAND_CHARACTERS],
                    "lock_path": str(arguments.lock.resolve()),
                    "uid": os.getuid(),
                    "worktree": arguments.worktree or str(Path(__file__).resolve().parent.parent),
                })
                del metadata["waiting_for_host_slot"]
                metadata["host_slot"] = Path(slot.name).name
                write_metadata(handle, metadata)
            if arguments.marker is not None:
                metadata["simulator"] = {
                    "marker": str(arguments.marker),
                    "keep_booted": arguments.keep_booted,
                    "booted_when_leased": simulator_booted(arguments.marker, arguments.development_state),
                }
                write_metadata(handle, metadata)
            if interrupted is not None:
                return 128 + interrupted

            environment = os.environ.copy()
            environment["TRON_IOS_TEST_LOCK_HELD"] = "1"
            environment["TRON_IOS_TEST_LEASE_FD"] = str(handle.fileno())
            environment["TRON_IOS_TEST_LEASE_LOCK"] = str(arguments.lock)
            if slot is not None:
                environment["TRON_IOS_TEST_SLOT_FD"] = str(slot.fileno())
            rebuild_fds = ()
            if arguments.rebuild_lock is not None:
                from tron_rebuild_lock import RebuildLock, RebuildBusy
                rebuild_owner = RebuildLock(arguments.rebuild_lock)
                try:
                    rebuild_fds = (rebuild_owner.__enter__(),)
                except RebuildBusy as error:
                    print(f'STOP: {error}', file=sys.stderr)
                    return LOCKED_EXIT
                environment['TRON_REBUILD_LOCK_FD'] = str(rebuild_fds[0])
                environment['TRON_REBUILD_LOCK_PATH'] = str(arguments.rebuild_lock)
            elif os.environ.get('TRON_REBUILD_LOCK_FD') is not None:
                from tron_rebuild_lock import inherited_fd
                rebuild_fds = (inherited_fd(),)
            process = subprocess.Popen(
                arguments.command,
                env=environment,
                start_new_session=True,
                pass_fds=((handle.fileno(),) if slot is None else (handle.fileno(), slot.fileno())) + rebuild_fds,
            )
            if interrupted is not None:
                forward(interrupted, None)
            return_code = process.wait()
            status = 128 + interrupted if interrupted is not None else return_code
            if interrupted is not None and not wait_for_command_tree(process.pid):
                print(
                    f"warning: the command tree of this lease was still running "
                    f"{COMMAND_TREE_GRACE_SECONDS:g}s after the signal; releasing the iOS test simulator anyway",
                    file=sys.stderr,
                )
            return status
        finally:
            if rebuild_owner is not None:
                rebuild_owner.__exit__(None, None, None)
            for signum, handler in previous.items():
                signal.signal(signum, handler)
            if held:
                if process is not None and arguments.marker is not None and not arguments.keep_booted:
                    release_simulator(arguments.marker, arguments.development_state)
                handle.seek(0)
                handle.truncate()
                if arguments.remove_empty_lane:
                    remove_empty_lane(arguments.lock, handle)
            if slot is not None:
                slot.seek(0)
                slot.truncate()
                slot.close()


if __name__ == "__main__":
    raise SystemExit(main())
