// Post-patch verification: a patch that merely *writes* is not a fix.
// After the fixer applies a change, run the project's own check command
// (tests/lint, argv array, never a shell string) inside the workspace.
// If the check fails, restore the file's original bytes and throw, so
// the runner/supervisor route the item to the morning human list with
// the check output tail as the reason — a broken tree is never left
// behind and never counted as "fixed".
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { checkPatchPath } from "./fixer.mjs";

export function runCheck({ command, workspace, timeoutMs = 120000, execFileImpl = execFile }) {
  if (!Array.isArray(command) || command.length === 0 || typeof command[0] !== "string" || !command[0] || command.some((c) => typeof c !== "string")) {
    return Promise.reject(new Error("check command must be a non-empty argv array"));
  }
  return new Promise((resolvePromise) => {
    execFileImpl(command[0], command.slice(1), {
      cwd: workspace, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      const tail = `${stdout ?? ""}${stderr ?? ""}`.trim().split("\n").slice(-12).join("\n");
      if (err) {
        const why = err.killed ? `timed out after ${timeoutMs}ms` : `exit ${err.code ?? err.message}`;
        resolvePromise({ ok: false, detail: `check failed (${why})${tail ? `: ${tail}` : ""}` });
      } else {
        resolvePromise({ ok: true, detail: tail ? `check passed: ${tail.split("\n").pop()}` : "check passed" });
      }
    });
  });
}

// Wrap a fixer(item) so every applied patch must survive the check.
// The snapshot is taken before the fixer runs (the patch target is the
// issue's component, same pinning the proposer uses); a fixer that
// declines/throws never triggers the check and nothing is restored.
export function createVerifiedFixer({ workspace, fixer, command, timeoutMs, runCheckImpl = runCheck }) {
  if (!fixer) throw new Error("createVerifiedFixer requires a fixer");
  return async (item) => {
    let snapshot = null;
    const fileArg = item.component ?? item.file;
    try {
      // Snapshot the same file the proposer patches: it accepts
      // item.component ?? item.file, so an item carrying only `file`
      // previously got no snapshot and a failed check left the broken
      // patch in place while reporting "patch reverted".
      const { target } = checkPatchPath(workspace, fileArg);
      if (existsSync(target)) snapshot = { target, bytes: readFileSync(target) };
    } catch { /* unresolvable component: fixer will throw its own reason */ }
    const detail = await fixer(item);
    const verdict = await runCheckImpl({ command, workspace, timeoutMs });
    if (!verdict.ok) {
      if (!snapshot) {
        // No snapshot was taken (component/file missing or unresolvable
        // before the fixer ran), so there is nothing to restore: the
        // patch the fixer applied is still in the tree. Reporting
        // "patch reverted" here would be false — say so and route to
        // human review instead.
        throw new Error(`patch NOT reverted (no pre-patch snapshot to restore, human review), ${verdict.detail}`);
      }
      if (snapshot) {
        // The check command is arbitrary project code running between
        // snapshot and restore: it (or anything it spawns) can swap the
        // patched file for a symlink escaping the workspace or pointing
        // at a sensitive path, and a blind restore write would follow
        // it and overwrite that outside file while reporting "patch
        // reverted". Re-run the path fence at restore time and only
        // write if it still resolves to the same in-workspace target.
        let restoreTarget = null;
        try {
          const again = checkPatchPath(workspace, fileArg);
          if (again.target === snapshot.target) restoreTarget = again.target;
        } catch { /* fence now refuses: do not write through it */ }
        if (!restoreTarget) {
          throw new Error(`patch NOT reverted (restore target no longer passes the workspace fence, human review), ${verdict.detail}`);
        }
        writeFileSync(restoreTarget, snapshot.bytes);
      }
      throw new Error(`patch reverted, ${verdict.detail}`);
    }
    return `${detail}; ${verdict.detail}`;
  };
}

// Env form: JSON argv array (["npm","test"]) or plain space-split for
// simple commands ("npm test"). No shell is ever involved either way.
export function parseCheckCommand(raw) {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some((c) => typeof c !== "string" || !c)) {
      throw new Error("NIGHT_SHIFT_CHECK_CMD JSON must be a non-empty array of strings");
    }
    return parsed;
  }
  return trimmed.split(/\s+/);
}
