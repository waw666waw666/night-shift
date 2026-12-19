import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLock } from "../src/lock.mjs";

const logIn = () => join(mkdtempSync(join(tmpdir(), "ns-lock-")), "shift.jsonl");

test("acquire creates the lock next to the log; release removes it", () => {
  const log = logIn();
  const lock = acquireLock(log, { pid: 111 });
  assert.equal(lock.lockPath, `${log}.lock`);
  assert.equal(JSON.parse(readFileSync(lock.lockPath, "utf8")).pid, 111);
  lock.release();
  assert.equal(existsSync(lock.lockPath), false);
  lock.release(); // idempotent
});

test("a live owner's lock refuses a second run and names the pid", () => {
  const log = logIn();
  const first = acquireLock(log, { pid: 222 });
  assert.throws(
    () => acquireLock(log, { pid: 333, isAlive: (p) => p === 222 }),
    /already running \(pid 222/,
  );
  first.release();
});

test("a dead owner's stale lock is stolen (pull-the-plug recovery)", () => {
  const log = logIn();
  writeFileSync(`${log}.lock`, JSON.stringify({ pid: 444, token: "old", startedAt: "2026-12-18T00:00:00Z" }));
  const lock = acquireLock(log, { pid: 555, isAlive: () => false });
  assert.equal(JSON.parse(readFileSync(lock.lockPath, "utf8")).pid, 555);
  lock.release();
});

test("a corrupt lock file is stolen, not fatal", () => {
  const log = logIn();
  writeFileSync(`${log}.lock`, "not json{");
  const lock = acquireLock(log, { pid: 666, isAlive: () => true });
  assert.equal(JSON.parse(readFileSync(lock.lockPath, "utf8")).pid, 666);
  lock.release();
});

test("release never deletes a lock that was stolen by someone else", () => {
  const log = logIn();
  const mine = acquireLock(log, { pid: 777 });
  writeFileSync(mine.lockPath, JSON.stringify({ pid: 888, token: "theirs" }));
  mine.release();
  assert.equal(existsSync(mine.lockPath), true);
  assert.equal(JSON.parse(readFileSync(mine.lockPath, "utf8")).pid, 888);
});

test("publishing leaves no temp file and the lock is complete on arrival", () => {
  const log = logIn();
  const lock = acquireLock(log, { pid: 999 });
  const dir = log.slice(0, log.lastIndexOf("/"));
  assert.deepEqual(readdirSync(dir).sort(), ["shift.jsonl.lock"]);
  const body = JSON.parse(readFileSync(lock.lockPath, "utf8"));
  assert.equal(body.pid, 999);
  assert.ok(body.token && body.startedAt);
  lock.release();
});

test("stealing never deletes a live lock that replaced the stale one mid-steal", () => {
  const log = logIn();
  writeFileSync(`${log}.lock`, JSON.stringify({ pid: 444, token: "old", startedAt: "2026-12-18T00:00:00Z" }));
  // Another shift steals the stale lock and publishes its own live lock
  // after we read the stale owner but before we remove it.
  assert.throws(
    () => acquireLock(log, {
      pid: 555,
      isAlive: (p) => p === 888,
      onBeforeSteal: () => writeFileSync(
        `${log}.lock`,
        JSON.stringify({ pid: 888, token: "theirs", startedAt: "2026-12-20T00:00:00Z" }),
      ),
    }),
    /already running \(pid 888/,
  );
  const cur = JSON.parse(readFileSync(`${log}.lock`, "utf8"));
  assert.equal(cur.pid, 888);
  assert.equal(cur.token, "theirs");
});

test("release never deletes a live lock that replaced ours mid-release", () => {
  const log = logIn();
  const mine = acquireLock(log, {
    pid: 777,
    // Our lock is judged stale and stolen after we check the token but
    // before we remove the file; the path now holds a live owner's lock.
    onBeforeRelease: () => writeFileSync(
      `${log}.lock`,
      JSON.stringify({ pid: 888, token: "theirs", startedAt: "2026-12-20T00:00:00Z" }),
    ),
  });
  mine.release();
  const cur = JSON.parse(readFileSync(`${log}.lock`, "utf8"));
  assert.equal(cur.pid, 888);
  assert.equal(cur.token, "theirs");
});
