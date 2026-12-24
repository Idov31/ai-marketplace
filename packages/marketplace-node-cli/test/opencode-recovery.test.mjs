import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";

const parent = resolve(tmpdir());
const root = await mkdtemp(join(parent, "marketplace-recovery-"));
if (!root.startsWith(`${parent}${sep}marketplace-recovery-`)) throw new Error("Unsafe test directory.");
const storageBundle = join(root, "storage.cjs");
await build({ entryPoints: [fileURLToPath(new URL("../src/nodeStorage.ts", import.meta.url))], outfile: storageBundle, bundle: true, platform: "node", format: "cjs", target: "node22" });
const { NodeMarketplaceStorage, withOperationLock } = createRequire(import.meta.url)(storageBundle);
const corePath = fileURLToPath(new URL("../../marketplace-core/out/index.js", import.meta.url));
const { PackageInstaller } = createRequire(import.meta.url)(corePath);
const config = { repository: "team/repo", branch: "main", packageFolders: { skill: "Skills", command: "Commands", mcp: "Mcps", agent: "Agents", hook: "Hooks", rule: "Rules" }, platformPathOverrides: {}, defaultPlatform: "opencode" };
const source = { id: "team", label: "Team", provider: "github", host: "github.com", owner: "team", repository: "repo", branch: "main" };
const pkg = { manifest: { id: "example", qualifiedName: "@team/example", name: "@team/example", group: "team", type: "agent", version: "1.0.0", description: "Example", platforms: ["opencode"], delivery: ["workspace", "global"], entrypoint: "agent.md", tags: [] }, sourcePath: "/Agents/example", manifestPath: "/Agents/example/ai_marketplace.yaml", source, hotload: false, sourceRevision: "a".repeat(40) };
const payload = [{ relativePath: "agent.md", content: Buffer.from("---\ndescription: Example\nmode: all\n---\n{{packageRoot}}\n") }];
const childPath = join(root, "crash.cjs");
await writeFile(childPath, `const {PackageInstaller}=require(${JSON.stringify(corePath)}); const {NodeMarketplaceStorage,withOperationLock}=require(${JSON.stringify(storageBundle)}); const config=${JSON.stringify(config)}; const pkg=${JSON.stringify(pkg)}; const scope=process.argv[7]||'workspace'; const environment=process.argv[8]?JSON.parse(process.argv[8]):{}; const storage=new NodeMarketplaceStorage(process.argv[2],process.argv[3],environment); const run=new PackageInstaller(storage,config,async()=>[{relativePath:'agent.md',content:Buffer.from('---\\ndescription: Changed\\nmode: all\\n---\\n{{packageRoot}}\\n')}]); (async()=>{const current=(await run.listInstalled()).find(item=>item.scope===scope); const method=process.argv[5], target=process.argv[6]; const original=storage[method].bind(storage); storage[method]=async(...args)=>{await original(...args);if(args[1]===target)process.kill(process.pid,'SIGKILL');}; const action=process.argv[4]; await withOperationLock(storage,[scope],async()=>{if(action==='install')await run.install(pkg,'opencode',scope);else if(action==='update')await run.updateInstalled(pkg,current);else if(action==='revert')await run.revertInstalled(pkg,current,pkg.sourceRevision);else if(action==='offload')await run.offload(current);else if(action==='hotload')await run.hotload(current);else await run.uninstall(current);});})().catch(e=>{console.error(e);process.exit(2)});`);

const checkpoints = [
  ...["install", "update", "revert", "offload", "hotload", "uninstall"].map((action) => ({ action, method: "writeFileAtomic", path: ".ai_marketplace/installed.json", label: "state" })),
  { action: "install", method: "replaceDirectory", path: ".ai_marketplace/opencode/agents/example", label: "payload" },
  { action: "update", method: "writeFileAtomic", path: ".opencode/agents/example.md", label: "discovery" },
  { action: "offload", method: "move", path: ".ai_marketplace/opencode/agents/example", label: "move" },
  { action: "uninstall", method: "remove", path: ".opencode/agents/example.md", label: "remove" }
];
for (const { action, method, path, label } of checkpoints) {
  test(`recovers ${action} after termination at ${label}`, async () => {
    const workspace = join(root, `${action}-${label}-workspace`); const global = join(root, `${action}-${label}-global`);
    await mkdir(workspace); await mkdir(global);
    const storage = new NodeMarketplaceStorage(workspace, global, {});
    const installer = new PackageInstaller(storage, config, async () => payload);
    let original;
    if (action !== "install") original = await installer.install(pkg, "opencode", "workspace");
    if (action === "hotload") original = await installer.offload(original);
    const originalState = await storage.readFile("workspace", ".ai_marketplace/installed.json");
    const originalConfig = await storage.readFile("workspace", ".opencode/agents/example.md");
    const originalPath = original?.installedPath;
    const result = spawnSync(process.execPath, [childPath, workspace, global, action, method, path], { encoding: "utf8", timeout: 15000 });
    assert.notEqual(result.status, 0, result.stderr);
    assert.equal(await storage.exists("workspace", ".ai_marketplace/opencode-agent-journal.json"), true, result.stderr);
    const fresh = new PackageInstaller(new NodeMarketplaceStorage(workspace, global, {}), config, async () => payload);
    const recovered = await withOperationLock(storage, ["workspace"], () => fresh.listInstalled());
    assert.deepEqual(await storage.readFile("workspace", ".ai_marketplace/installed.json"), originalState);
    assert.deepEqual(await storage.readFile("workspace", ".opencode/agents/example.md"), originalConfig);
    assert.equal(await storage.exists("workspace", ".ai_marketplace/opencode-agent-journal.json"), false);
    assert.equal(recovered[0]?.installedPath, originalPath);
    if (originalPath) assert.equal(await readFile(join(workspace, originalPath, "agent.md"), "utf8"), Buffer.from(payload[0].content).toString());
    else assert.equal(await storage.exists("workspace", ".ai_marketplace/opencode/agents/example"), false);
  });
}

test("rejects tampered journal paths without changing unrelated files", async () => {
  const workspace = join(root, "tampered-workspace"); const global = join(root, "tampered-global");
  await mkdir(workspace); await mkdir(global);
  const storage = new NodeMarketplaceStorage(workspace, global, {});
  const installer = new PackageInstaller(storage, config, async () => payload);
  await installer.install(pkg, "opencode", "workspace");
  const result = spawnSync(process.execPath, [childPath, workspace, global, "update", "writeFileAtomic", ".opencode/agents/example.md"], { encoding: "utf8", timeout: 15000 });
  assert.notEqual(result.status, 0);
  const journalPath = join(workspace, ".ai_marketplace", "opencode-agent-journal.json");
  const journal = JSON.parse(await readFile(journalPath, "utf8"));
  journal.directories[0].path = "../../outside";
  await writeFile(journalPath, JSON.stringify(journal));
  const sentinel = join(root, "outside"); await writeFile(sentinel, "keep");
  await assert.rejects(() => new PackageInstaller(storage, config, async () => payload).listInstalled(), /recovery directory/);
  assert.equal(await readFile(sentinel, "utf8"), "keep");
});

test("requires the original custom root to recover an interrupted global operation", async () => {
  const workspace = join(root, "custom-workspace"); const global = join(root, "custom-global");
  const originalRoot = join(root, "original-config"); const otherRoot = join(root, "other-config");
  await mkdir(workspace); await mkdir(global); await mkdir(otherRoot);
  const environment = { OPENCODE_CONFIG_DIR: originalRoot };
  const storage = new NodeMarketplaceStorage(workspace, global, environment);
  const installer = new PackageInstaller(storage, config, async () => payload);
  await installer.install(pkg, "opencode", "global");
  const before = await readFile(join(originalRoot, "agents", "example.md"), "utf8");
  const result = spawnSync(process.execPath, [childPath, workspace, global, "update", "writeFileAtomic", ".config/opencode/agents/example.md", "global", JSON.stringify(environment)], { encoding: "utf8", timeout: 15000 });
  assert.notEqual(result.status, 0, result.stderr);
  const wrongStorage = new NodeMarketplaceStorage(workspace, global, { OPENCODE_CONFIG_DIR: otherRoot });
  await assert.rejects(() => new PackageInstaller(wrongStorage, config, async () => payload).listInstalled(), /directory changed/);
  assert.equal(await wrongStorage.exists("global", ".config/opencode/agents/example.md"), false);
  await withOperationLock(storage, ["global"], () => new PackageInstaller(storage, config, async () => payload).listInstalled());
  assert.equal(await readFile(join(originalRoot, "agents", "example.md"), "utf8"), before);
});

test("retries recovery safely after recovery itself is interrupted", async () => {
  const workspace = join(root, "retry-workspace"); const global = join(root, "retry-global");
  await mkdir(workspace); await mkdir(global);
  const storage = new NodeMarketplaceStorage(workspace, global, {});
  const installer = new PackageInstaller(storage, config, async () => payload);
  await installer.install(pkg, "opencode", "workspace");
  const before = await readFile(join(workspace, ".opencode", "agents", "example.md"), "utf8");
  spawnSync(process.execPath, [childPath, workspace, global, "update", "writeFileAtomic", ".opencode/agents/example.md"], { timeout: 15000 });
  const recoveryPath = join(root, "recovery-crash.cjs");
  await writeFile(recoveryPath, `const {PackageInstaller}=require(${JSON.stringify(corePath)});const {NodeMarketplaceStorage,withOperationLock}=require(${JSON.stringify(storageBundle)});const storage=new NodeMarketplaceStorage(process.argv[2],process.argv[3],{});const original=storage.replaceDirectory.bind(storage);storage.replaceDirectory=async(...args)=>{await original(...args);process.kill(process.pid,'SIGKILL')};withOperationLock(storage,['workspace'],()=>new PackageInstaller(storage,${JSON.stringify(config)},async()=>[]).listInstalled());`);
  const result = spawnSync(process.execPath, [recoveryPath, workspace, global], { timeout: 15000 });
  assert.notEqual(result.status, 0);
  assert.equal(await storage.exists("workspace", ".ai_marketplace/opencode-agent-journal.json"), true);
  await withOperationLock(storage, ["workspace"], () => new PackageInstaller(storage, config, async () => payload).listInstalled());
  assert.equal(await readFile(join(workspace, ".opencode", "agents", "example.md"), "utf8"), before);
  assert.equal(await storage.exists("workspace", ".ai_marketplace/opencode-agent-journal.json"), false);
});

test("does not recover a transaction while another process still owns its lock", async () => {
  const workspace = join(root, "live-workspace"); const global = join(root, "live-global");
  await mkdir(workspace); await mkdir(global);
  const storage = new NodeMarketplaceStorage(workspace, global, {});
  await new PackageInstaller(storage, config, async () => payload).install(pkg, "opencode", "workspace");
  const waitingPath = join(root, "waiting.cjs");
  await writeFile(waitingPath, `const {PackageInstaller}=require(${JSON.stringify(corePath)});const {NodeMarketplaceStorage,withOperationLock}=require(${JSON.stringify(storageBundle)});const storage=new NodeMarketplaceStorage(process.argv[2],process.argv[3],{});const run=new PackageInstaller(storage,${JSON.stringify(config)},async()=>[{relativePath:'agent.md',content:Buffer.from('---\\ndescription: Changed\\nmode: all\\n---\\n{{packageRoot}}\\n')}]);(async()=>{const installed=(await run.listInstalled())[0];const original=storage.writeFileAtomic.bind(storage);storage.writeFileAtomic=async(...args)=>{await original(...args);if(args[1]==='.opencode/agents/example.md'){console.log('READY');await new Promise(()=>setInterval(()=>{},1000));}};await withOperationLock(storage,['workspace'],()=>run.updateInstalled(${JSON.stringify(pkg)},installed));})().catch(e=>{console.error(e);process.exit(2)});`);
  const child = spawn(process.execPath, [waitingPath, workspace, global], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  try {
    const [data] = await Promise.race([once(child.stdout, "data"), new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error("Timed out waiting for live transaction")), 10000); timer.unref(); })]);
    assert.match(String(data), /READY/);
    await assert.rejects(() => new PackageInstaller(storage, config, async () => payload).listInstalled(), /operation holds|still running/);
  } finally {
    child.kill("SIGKILL");
    if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
  }
  await withOperationLock(storage, ["workspace"], () => new PackageInstaller(storage, config, async () => payload).listInstalled());
  assert.equal(await storage.exists("workspace", ".ai_marketplace/opencode-agent-journal.json"), false);
});

test.after(async () => { await rm(root, { recursive: true, force: true }); });
