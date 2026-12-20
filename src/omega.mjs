// Omega governed verification layer (Future AGI Omega SDK).
// Every applied patch is re-checked inside an Omega harness sandbox:
// the patched file is seeded into a fresh governed workspace and a
// ground-truth command runs there (node --check for JS, existence +
// non-empty for other files). The receipt id is appended to the fix
// detail so the morning handover carries execution-backed evidence,
// not the model's say-so. A non-passing receipt rolls the patch back
// and routes the item to the human list, same contract as verify.mjs.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { checkPatchPath } from "./fixer.mjs";

const JS_EXT = /\.(mjs|cjs|js)$/i;

export function omegaCheckSpec(relPosix, content) {
  const files = { [relPosix]: content };
  if (JS_EXT.test(relPosix)) {
    return { command: process.execPath, args: ["--check", relPosix], files, label: `night-shift:${relPosix}` };
  }
  return {
    command: process.execPath,
    args: ["-e", "const fs=require('fs');const s=fs.statSync(process.argv[1]);if(!s.isFile()||s.size===0)process.exit(1)", relPosix],
    files,
    label: `night-shift:${relPosix}`,
  };
}

// harnessFactory: async () => harness with runGovernedCommand + stop.
// Default lazily imports the real SDK so triage-only runs never load it.
export function createOmegaGovernedFixer({ workspace, fixer, rootDir = ".omega/night-shift", harnessFactory }) {
  if (!fixer) throw new Error("createOmegaGovernedFixer requires a fixer");
  let harnessPromise = null;
  const getHarness = () => {
    if (!harnessPromise) {
      harnessPromise = harnessFactory
        ? harnessFactory()
        : import("@future-agi/omega-sdk").then(({ defineHarness }) =>
            defineHarness({ name: "night-shift", rootDir, sandbox: "local" }).start());
    }
    return harnessPromise;
  };
  const governed = async (item) => {
    let snapshot = null;
    let relPosix = null;
    // Snapshot the same file the proposer patches (component ?? file):
    // an item carrying only `file` previously got no snapshot and the
    // governed check was skipped entirely, returning an unverified
    // patch as if Omega had passed it.
    const fileArg = item?.component ?? item?.file;
    try {
      const checked = checkPatchPath(workspace, fileArg);
      relPosix = checked.relPosix;
      if (existsSync(checked.target)) snapshot = { target: checked.target, bytes: readFileSync(checked.target) };
    } catch { /* fixer will throw its own reason */ }
    const detail = await fixer(item);
    if (!snapshot || !relPosix) {
      // The fixer reported success but there is no snapshot to check
      // or roll back: never present that as governed-verified.
      throw new Error("patch NOT reverted (no pre-patch snapshot for omega governed check, human review)");
    }
    const rollback = () => {
      // Re-run the path fence before restoring (same discipline as
      // verify.mjs): the patched file may have been swapped for a
      // symlink escaping the workspace, and a blind restore write
      // would follow it and overwrite the outside file.
      try {
        const again = checkPatchPath(workspace, fileArg);
        if (again.target !== snapshot.target) return false;
        writeFileSync(again.target, snapshot.bytes);
        return true;
      } catch { return false; }
    };
    let patched;
    try { patched = readFileSync(snapshot.target, "utf8"); }
    catch (e) {
      throw new Error(`patch ${rollback() ? "reverted" : "NOT reverted (restore target no longer passes the workspace fence, human review)"}, omega governed check could not read patched file: ${e.message}`);
    }
    let result;
    try {
      const harness = await getHarness();
      result = await harness.runGovernedCommand(omegaCheckSpec(relPosix, patched));
    } catch (e) {
      throw new Error(`patch ${rollback() ? "reverted" : "NOT reverted (restore target no longer passes the workspace fence, human review)"}, omega governed check unavailable: ${e.message}`);
    }
    const status = result?.receipt?.status;
    if (status !== "passed") {
      throw new Error(`patch ${rollback() ? "reverted" : "NOT reverted (restore target no longer passes the workspace fence, human review)"}, omega governed check ${status ?? "unknown"} for ${relPosix} (receipt ${result?.receipt?.id ?? "none"})`);
    }
    return `${detail}; omega receipt ${result.receipt.id} passed`;
  };
  governed.stop = async () => {
    if (harnessPromise) {
      const harness = await harnessPromise.catch(() => null);
      harnessPromise = null;
      if (harness?.stop) await harness.stop();
    }
  };
  return governed;
}
