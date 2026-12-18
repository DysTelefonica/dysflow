# Runner lock ownership

[AccessPowerShellRunner.run](../../src/core/runner/access-runner.ts) uses the
[cross-process execution lock](../../src/core/runner/cross-process-lock.ts)
except for diagnostics and explicitly read-only VBA requests. This protocol
does not govern other locks or stop work that already outlived its lease.

## What protects a successor

Each acquisition creates a directory and an exclusive `owner-<uuid>.json`
marker. It proceeds only if its marker is the sole entry. This covers an
empty directory being removed and recreated during acquisition. Even two
acquisitions in the same process and millisecond have different names.

The heartbeat touches only that marker every 15 seconds. Its modification
time determines expiry after 30 seconds. Release unlinks only that marker,
then asks the filesystem to remove an **empty** directory. A delayed cleanup
cannot remove a populated replacement, even if ownership changed between
the unlink and directory removal. No identity check authorizes a recursive delete.

## Recovery and compatibility

Eviction rechecks the stale markers under a sibling claim and removes only
the observed names. Claims use the same ownership protocol. A live claim PID
defers recovery up to the 60-second ceiling. Empty legacy directories and
legacy `owner.json` locks use directory age. Unknown entries prevent eviction.
Drain old runners before upgrading: a running older binary still uses path-only cleanup.

Custom filesystem ports must support directory listing, exclusive marker
creation and empty-only directory removal like the [Node adapter](../../src/adapters/runner/node-lock-file-system.ts).
Use the release function returned by acquisition; a directory path alone
cannot release an active lease.

Standalone callers must pass the returned `release.marker` to
`startLockHeartbeat`, not the directory. Directory arguments throw before
starting a timer. The Node adapter rejects linked lock directories (including
junctions) when listing and cleaning them. These checks do not replace OS
permissions on the lock root. Failed writes clean up a partial marker without
removing another owner's marker on an exclusive-create collision.

The Node adapter starts a short-lived Node process for each marker removal.
It changes only that process's working directory, checks its device and file
identity against the original directory, then unlinks a single relative name.
This keeps a directory replacement from redirecting deletion to another tree.
Windows [locks the current directory against renaming](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-setcurrentdirectory);
on POSIX the working directory remains attached to the original directory.
If the helper cannot run or identity cannot be verified, cleanup fails closed.
There is no fallback to deleting a child through the absolute lock path.

The [ownership tests](../../test/core/runner/cross-process-lock.test.ts)
delay heartbeat and cleanup across takeover. The [runner test](../../test/core/runner/access-runner-lock-heartbeat.test.ts)
checks renewal past the initial deadline on a real temporary filesystem.
