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
import { writeFileSync, readFileSync, unlinkSync, linkSync } from "node:fs";
import { randomUUID } from "node:crypto";

const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e?.code === "EPERM"; } // exists but not ours to signal
};

export function acquireLock(logPath, { pid = process.pid, isAlive = pidAlive, now = () => new Date() } = {}) {
  const lockPath = `${logPath}.lock`;
  const token = randomUUID();
  const body = JSON.stringify({ pid, token, startedAt: now().toISOString() }) + "\n";
  const tmpPath = `${lockPath}.tmp-${pid}-${token}`;
  const publish = () => {
    writeFileSync(tmpPath, body, { flag: "wx" });
    try { linkSync(tmpPath, lockPath); }
    finally { try { unlinkSync(tmpPath); } catch { /* temp already gone */ } }
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      publish();
      return {
        lockPath,
        release() {
          try {
            const cur = JSON.parse(readFileSync(lockPath, "utf8"));
            if (cur.token === token) unlinkSync(lockPath);
          } catch { /* already gone or replaced: nothing to release */ }
        },
      };
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
      let owner = null;
      try { owner = JSON.parse(readFileSync(lockPath, "utf8")); } catch { /* corrupt lock */ }
      if (owner && isAlive(owner.pid)) {
        throw new Error(
          `another night shift is already running (pid ${owner.pid}, started ${owner.startedAt ?? "unknown"}, lock ${lockPath}); refusing to share the evidence log`,
        );
      }
      // Stale or corrupt lock (previous run was killed): steal it.
      try { unlinkSync(lockPath); } catch { /* raced: next attempt sees the new owner */ }
    }
  }
  throw new Error(`could not acquire lock ${lockPath} after stealing a stale lock; another run may have just started`);
}
