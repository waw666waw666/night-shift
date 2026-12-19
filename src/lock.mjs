// Single-instance lock for the >=6h evidence run: two shifts appending to
// the same log would interleave heartbeats and corrupt the evidence span,
// and two fixers patching one workspace would fight. The lock file sits
// next to the log (<log>.lock), is created exclusively, and records the
// owner pid + a random token. A lock whose pid is dead (pull-the-plug,
// crash, reboot) is stolen so recovery is never blocked by a stale lock;
// a lock held by a live pid refuses the second run up front, naming the
// pid. Release only removes the file if the token still matches, so a
// stolen lock is never deleted by its previous owner.
//
// Publishing is atomic: the body is written to a unique temp file first,
// then hard-linked into place (link fails with EEXIST if the lock already
// exists). Creating the lock directly with "wx" would expose an empty file
// between create and write, and a second shift starting in that window
// would read it as a corrupt lock, steal it, and run concurrently.
import { writeFileSync, readFileSync, unlinkSync, linkSync, renameSync } from "node:fs";
import { randomUUID } from "node:crypto";

const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e?.code === "EPERM"; } // exists but not ours to signal
};

export function acquireLock(logPath, { pid = process.pid, isAlive = pidAlive, now = () => new Date(), onBeforeSteal = null, onBeforeRelease = null } = {}) {
  const lockPath = `${logPath}.lock`;
  const token = randomUUID();
  const body = JSON.stringify({ pid, token, startedAt: now().toISOString() }) + "\n";
  const tmpPath = `${lockPath}.tmp-${pid}-${token}`;
  const publish = () => {
    writeFileSync(tmpPath, body, { flag: "wx" });
    try { linkSync(tmpPath, lockPath); }
    finally { try { unlinkSync(tmpPath); } catch { /* temp already gone */ } }
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      publish();
      return {
        lockPath,
        release() {
          // Never read-then-unlink by path: between the token check and
          // the unlink, this lock could be judged stale, stolen, and
          // replaced by a live owner's lock, which the unlink would
          // then delete and let a third shift run concurrently. Rename
          // atomically, verify the moved bytes carry our token, and
          // link a foreign lock back untouched (same discipline as
          // stealing).
          let raw;
          try { raw = readFileSync(lockPath, "utf8"); } catch { return; }
          let cur = null;
          try { cur = JSON.parse(raw); } catch { /* corrupt: not ours */ }
          if (!cur || cur.token !== token) return;
          onBeforeRelease?.();
          const trashPath = `${lockPath}.release-${pid}-${token}`;
          try { renameSync(lockPath, trashPath); } catch { return; }
          let movedRaw = null;
          try { movedRaw = readFileSync(trashPath, "utf8"); } catch { /* unreadable */ }
          if (movedRaw === raw) {
            try { unlinkSync(trashPath); } catch { /* already gone */ }
            return;
          }
          try { linkSync(trashPath, lockPath); } catch { /* a third lock already published */ }
          try { unlinkSync(trashPath); } catch { /* already gone */ }
        },
      };
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
      let owner = null, raw = null;
      try { raw = readFileSync(lockPath, "utf8"); owner = JSON.parse(raw); } catch { /* corrupt lock */ }
      if (owner && isAlive(owner.pid)) {
        throw new Error(
          `another night shift is already running (pid ${owner.pid}, started ${owner.startedAt ?? "unknown"}, lock ${lockPath}); refusing to share the evidence log`,
        );
      }
      // Stale or corrupt lock (previous run was killed): steal it, but
      // never by blind unlink — another shift may have stolen the same
      // stale lock and published its own live lock since we read it, and
      // unlinking by path would delete that live lock and let both run.
      // Rename is atomic: exactly one stealer moves the file. Verify the
      // moved bytes are the stale lock we judged; if they are someone
      // else's newer lock, link it back untouched and refuse/retry.
      onBeforeSteal?.();
      const trashPath = `${lockPath}.steal-${pid}-${token}`;
      try { renameSync(lockPath, trashPath); }
      catch { continue; /* raced: next attempt sees the new owner */ }
      let movedRaw = null;
      try { movedRaw = readFileSync(trashPath, "utf8"); } catch { /* unreadable: treat as not ours to judge */ }
      if (movedRaw !== null && movedRaw === raw) {
        try { unlinkSync(trashPath); } catch { /* already gone */ }
        continue; // stale lock removed; retry publish
      }
      let moved = null;
      try { moved = JSON.parse(movedRaw); } catch { /* corrupt newer lock */ }
      try { linkSync(trashPath, lockPath); } catch { /* a third lock already published */ }
      try { unlinkSync(trashPath); } catch { /* already gone */ }
      if (moved && isAlive(moved.pid)) {
        throw new Error(
          `another night shift is already running (pid ${moved.pid}, started ${moved.startedAt ?? "unknown"}, lock ${lockPath}); refusing to share the evidence log`,
        );
      }
      // Newer lock was stale/corrupt too: loop and judge it afresh.
    }
  }
  throw new Error(`could not acquire lock ${lockPath} after stealing a stale lock; another run may have just started`);
}
