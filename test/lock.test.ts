import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { git } from "../src/git.js";
import { isSubagentChild, shouldAutoSync, withLock, writeSyncState } from "../src/lock.js";

test("isSubagentChild detects subagent environment variables", () => {
  delete process.env.PI_SUBAGENT_DEPTH;
  delete process.env.OMP_SUBAGENT_DEPTH;
  delete process.env.OMP_IS_SUBAGENT;
  assert.equal(isSubagentChild(), false);

  process.env.OMP_SUBAGENT_DEPTH = "1";
  assert.equal(isSubagentChild(), true);

  delete process.env.OMP_SUBAGENT_DEPTH;
  process.env.OMP_IS_SUBAGENT = "true";
  assert.equal(isSubagentChild(), true);

  delete process.env.OMP_IS_SUBAGENT;
});

test("withLock handles process locking and cleanup", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-lock-test-"));
  const deps = { dir: root };

  const result1 = await withLock(undefined, async () => "executed-1", deps);
  assert.equal(result1, "executed-1");

  const lockFile = path.join(root, ".git-sync", "lock");
  await assert.rejects(async () => fs.stat(lockFile));
});

test("withLock serializes concurrent in-process calls without self-deadlock", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-lock-concurrent-"));
  const deps = { dir: root };
  const order: number[] = [];

  const task1 = withLock(
    undefined,
    async () => {
      await new Promise((r) => setTimeout(r, 50));
      order.push(1);
      return "res1";
    },
    deps
  );

  const task2 = withLock(
    undefined,
    async () => {
      order.push(2);
      return "res2";
    },
    deps
  );

  const [res1, res2] = await Promise.all([task1, task2]);
  assert.equal(res1, "res1");
  assert.equal(res2, "res2");
  assert.deepEqual(order, [1, 2]);
});


async function spawnLiveHolder(root: string): Promise<{ child: ChildProcess; lockFile: string }> {
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 5000)"], { stdio: "ignore" });
  assert.ok(child.pid, "child process must have a pid");
  const stateDir = path.join(root, ".git-sync");
  await fs.mkdir(stateDir, { recursive: true });
  const lockFile = path.join(stateDir, "lock");
  await fs.writeFile(lockFile, JSON.stringify({ pid: child.pid, startedAt: new Date().toISOString() }));
  return { child, lockFile };
}

test("withLock returns undefined after waitMs when another live PID holds the lock", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-lock-busy-"));
  const { child, lockFile } = await spawnLiveHolder(root);
  try {
    let ran = false;
    const result = await withLock(
      undefined,
      async () => {
        ran = true;
        return "should-not-run";
      },
      { dir: root },
      { waitMs: 50 }
    );
    assert.equal(result, undefined);
    assert.equal(ran, false);
    // The foreign lock must be left intact.
    assert.ok(await fs.stat(lockFile));
  } finally {
    child.kill();
  }
});

test("withLock waits and runs the callback once the other live PID releases the lock", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-lock-wait-"));
  const { child, lockFile } = await spawnLiveHolder(root);
  try {
    setTimeout(() => {
      void fs.rm(lockFile, { force: true });
    }, 150);
    const result = await withLock(undefined, async () => "executed-after-wait", { dir: root }, { waitMs: 1500 });
    assert.equal(result, "executed-after-wait");
    await assert.rejects(async () => fs.stat(lockFile));
  } finally {
    child.kill();
  }
});
test("shouldAutoSync skips a recent sync and allows one older than the stale interval", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-stale-sync-"));
  await git(["init", "-b", "main"], root);
  await git(["remote", "add", "origin", "https://example.invalid/repo.git"], root);
  await fs.writeFile(path.join(root, "omp-sync.jsonc"), JSON.stringify({ syncMode: "startIfStale" }));
  const deps = { dir: root };

  await writeSyncState({ lastAutoSyncAt: new Date(Date.now() - 9 * 60_000).toISOString() }, root);
  assert.equal(await shouldAutoSync(deps), false);

  await writeSyncState({ lastAutoSyncAt: new Date(Date.now() - 10 * 60_000 - 1_000).toISOString() }, root);
  assert.equal(await shouldAutoSync(deps), true);
});

