import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";

const root = await mkdtemp(join(tmpdir(), "marketplace-storage-test-"));
const output = join(root, "storage.cjs");
await build({ entryPoints: [fileURLToPath(new URL("../src/nodeStorage.ts", import.meta.url))], outfile: output, bundle: true, platform: "node", format: "cjs", target: "node22" });
const { NodeMarketplaceStorage, withOperationLock } = createRequire(import.meta.url)(output);

test("agent snapshots enumerate files and reject workspace escapes", async () => {
  const workspace = join(root, "workspace");
  const global = join(root, "global");
  await mkdir(join(workspace, "payload", "nested"), { recursive: true });
  await mkdir(global);
  await writeFile(join(workspace, "payload", "nested", "data.txt"), "data");
  const storage = new NodeMarketplaceStorage(workspace, global);
  assert.deepEqual(await storage.listFiles("workspace", "payload"), ["nested/data.txt"]);
  await assert.rejects(storage.listFiles("workspace", "../global"), /escapes|Unsafe/);
});

test("agent snapshots reject symlinks in the payload", async (t) => {
  const workspace = join(root, "symlink-workspace");
  const global = join(root, "global");
  await mkdir(join(workspace, "payload"), { recursive: true });
  const storage = new NodeMarketplaceStorage(workspace, global);
  try { await symlink(global, join(workspace, "payload", "link"), "junction"); }
  catch (error) { if (error.code === "EPERM" || error.code === "EACCES") { t.skip("Creating symlinks is unavailable"); return; } throw error; }
  await assert.rejects(storage.listFiles("workspace", "payload"), /[Ss]ymbolic link/);
});

test("OpenCode directory overrides use native precedence and reject traversal", async () => {
  const workspace = join(root, "override-workspace");
  const global = join(root, "override-global");
  const xdg = join(root, "xdg");
  const custom = join(root, "custom");
  await mkdir(workspace); await mkdir(global);
  const first = new NodeMarketplaceStorage(workspace, global, { XDG_CONFIG_HOME: xdg });
  await first.writeFile("global", ".config/opencode/skills/example/SKILL.md", Buffer.from("xdg"));
  assert.equal(await readFile(join(xdg, "opencode", "skills", "example", "SKILL.md"), "utf8"), "xdg");
  const second = new NodeMarketplaceStorage(workspace, global, { XDG_CONFIG_HOME: xdg, OPENCODE_CONFIG_DIR: custom });
  await second.writeFile("global", ".config/opencode/opencode.json", Buffer.from("{}"));
  assert.equal(await readFile(join(custom, "opencode.json"), "utf8"), "{}");
  assert.notEqual(first.openCodeConfigRoot().identity, second.openCodeConfigRoot().identity);
  await assert.rejects(second.writeFile("global", ".config/opencode/../../outside", Buffer.from("bad")), /escapes|Unsafe/);
  assert.throws(() => new NodeMarketplaceStorage(workspace, global, { OPENCODE_CONFIG_DIR: "relative" }), /absolute/);
});

test("fresh dead locks are released only for an interrupted agent journal", async () => {
  const workspace = join(root, "lock-workspace"); const global = join(root, "lock-global");
  await mkdir(join(workspace, ".ai_marketplace"), { recursive: true }); await mkdir(global);
  const storage = new NodeMarketplaceStorage(workspace, global, {});
  const lock = join(workspace, ".ai_marketplace", ".operation.lock");
  const journal = join(workspace, ".ai_marketplace", "opencode-agent-journal.json");
  const child = spawnSync(process.execPath, ["-e", ""], { timeout: 10000 });
  assert.equal(child.status, 0);
  await writeFile(lock, JSON.stringify({ pid: child.pid, startedAt: new Date().toISOString() }));
  await assert.rejects(() => withOperationLock(storage, ["workspace"], async () => {}), /operation holds/);
  await writeFile(journal, JSON.stringify({ version: 1, ownerPid: child.pid }));
  await withOperationLock(storage, ["workspace"], async () => {});
  await writeFile(lock, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  await assert.rejects(() => withOperationLock(storage, ["workspace"], async () => {}), /operation holds/);
});
