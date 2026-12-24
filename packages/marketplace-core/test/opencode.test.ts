import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { editOpenCodeMcpServer, PackageInstaller, readMcpHostConfig, supportsPlatformScope, validateMarketplaceManifest, type InstallScope, type MarketplaceConfig, type MarketplacePackage, type MarketplaceStorage, type PackageFile } from "../src";

class MemoryStorage implements MarketplaceStorage {
  public readonly files = new Map<string, Uint8Array>();
  public failAfter?: { operation: string; path: string };
  private fail(operation: string, path: string): void {
    if (this.failAfter?.operation === operation && this.failAfter.path === path) { this.failAfter = undefined; throw new Error(`Injected ${operation} failure`); }
  }
  public async resolveLocalPath(scope: InstallScope, path: string) { return `/test/${scope}/${path}`; }
  public async readFile(scope: InstallScope, path: string) { return this.files.get(`${scope}:${path}`); }
  public async exists(scope: InstallScope, path: string) { return [...this.files.keys()].some((key) => key === `${scope}:${path}` || key.startsWith(`${scope}:${path}/`)); }
  public async listFiles(scope: InstallScope, path: string) { return [...this.files.keys()].filter((key) => key.startsWith(`${scope}:${path}/`)).map((key) => key.slice(`${scope}:${path}/`.length)).sort(); }
  public async writeFile(scope: InstallScope, path: string, content: Uint8Array) { this.files.set(`${scope}:${path}`, content); this.fail("writeFile", path); }
  public async writeFileAtomic(scope: InstallScope, path: string, content: Uint8Array) { await this.writeFile(scope, path, content); this.fail("writeFileAtomic", path); }
  public async replaceDirectory(scope: InstallScope, path: string, files: readonly PackageFile[]) { await this.remove(scope, path); for (const file of files) await this.writeFile(scope, `${path}/${file.relativePath}`, file.content); this.fail("replaceDirectory", path); }
  public async move(scope: InstallScope, from: string, to: string) {
    if (await this.exists(scope, to)) throw new Error("Destination exists");
    const prefix = `${scope}:${from}`;
    for (const [key, content] of [...this.files]) if (key === prefix || key.startsWith(`${prefix}/`)) { this.files.delete(key); this.files.set(`${scope}:${to}${key.slice(prefix.length)}`, content); }
    this.fail("move", from);
  }
  public async remove(scope: InstallScope, path: string) { for (const key of [...this.files.keys()]) if (key === `${scope}:${path}` || key.startsWith(`${scope}:${path}/`)) this.files.delete(key); this.fail("remove", path); }
}

const config: MarketplaceConfig = { repository: "team/repo", branch: "main", packageFolders: { skill: "Skills", command: "Commands", agent: "Agents", mcp: "Mcps", hook: "Hooks", rule: "Rules" }, platformPathOverrides: {}, defaultPlatform: "opencode" };
function manifest(override: unknown = "opencode.md") {
  return { schema_version: 1, minimum_reader_schema_version: 1, package: { name: "@team/example", type: "agent", version: "1.0.0", description: "Example", entrypoint: "example.toml", platform_entrypoints: { opencode: override } }, targets: { platforms: ["codex", "opencode"], delivery: ["workspace", "global"] } };
}
function pkg(): MarketplacePackage {
  return { manifest: validateMarketplaceManifest(manifest(), "test").manifest, sourcePath: "/Agents/example", manifestPath: "/Agents/example/ai_marketplace.yaml", hotload: false, source: { id: "team", label: "Team", provider: "github", host: "github.com", owner: "team", repository: "repo", branch: "main" } };
}
const files: PackageFile[] = [{ relativePath: "example.toml", content: Buffer.from("name = 'example'") }, { relativePath: "opencode.md", content: Buffer.from("resources: {{packageRoot}}") }];

describe("OpenCode support", () => {
  it("does not expose uncommitted state to a concurrent reader in the same process", async () => {
    let pause!: () => void;
    let resume!: () => void;
    const stateWritten = new Promise<void>((resolve) => { pause = resolve; });
    const continueOperation = new Promise<void>((resolve) => { resume = resolve; });
    class PausedStorage extends MemoryStorage {
      public override async writeFileAtomic(scope: InstallScope, path: string, content: Uint8Array): Promise<void> {
        await super.writeFileAtomic(scope, path, content);
        if (path === ".ai_marketplace/installed.json") { pause(); await continueOperation; }
      }
    }
    const storage = new PausedStorage();
    const installer = new PackageInstaller(storage, config, async () => files);
    const install = installer.install(pkg(), "opencode", "workspace");
    await stateWritten;
    try {
      await assert.rejects(() => new PackageInstaller(storage, config, async () => files).listInstalledScope("workspace"), /operation is already running/);
      let lockAttempted = false;
      const lockedStorage: MarketplaceStorage = Object.create(storage) as MarketplaceStorage;
      lockedStorage.withRecoveryLock = async () => { lockAttempted = true; throw new Error("scope lock is busy"); };
      await assert.rejects(() => new PackageInstaller(lockedStorage, config, async () => files).listInstalledScope("workspace"), /scope lock is busy/);
      assert.equal(lockAttempted, true);
    } finally {
      resume();
    }
    await install;
    assert.equal((await installer.listInstalledScope("workspace"))[0]?.id, "example");
  });
  it("validates all entrypoints before filtering Harness-only files for install, update and revert", async () => {
    const storage = new MemoryStorage();
    const mixed = { ...pkg(), manifest: { ...pkg().manifest, entrypoint: "package.json", platformEntrypoints: { opencode: "opencode.md" } }, sourceRevision: "a".repeat(40) };
    const payload = [{ relativePath: "package.json", content: Buffer.from('{"dsh":{"bundle":true}}') }, files[1]];
    const installer = new PackageInstaller(storage, config, async () => payload);
    const installed = await installer.install(mixed, "opencode", "workspace");
    const updated = await installer.updateInstalled(mixed, installed);
    await installer.revertInstalled(mixed, updated, mixed.sourceRevision);
    assert.equal(await storage.exists("workspace", ".ai_marketplace/opencode/agents/example/package.json"), false);
    assert.equal(await storage.exists("workspace", ".opencode/agents/example.md"), true);
  });
  it("allows other declared entrypoints in Claude flat packages but rejects companion resources", async () => {
    const mixed = { ...pkg(), manifest: { ...pkg().manifest, platforms: ["codex", "claude"] as const, platformEntrypoints: { claude: "agent.md" } } };
    const payload = [files[0], { relativePath: "agent.md", content: Buffer.from("Claude agent") }];
    const storage = new MemoryStorage();
    const installer = new PackageInstaller(storage, config, async () => payload);
    await installer.install(mixed, "claude", "workspace");
    assert.equal(Buffer.from((await storage.readFile("workspace", ".claude/agents/example.md"))!).toString(), "Claude agent");
    await assert.rejects(() => new PackageInstaller(new MemoryStorage(), config, async () => [...payload, { relativePath: "extra.txt", content: Buffer.from("extra") }]).install(mixed, "claude", "workspace"), /only its Markdown entrypoint/);
  });
  it("reads an unaffected scope when another scope has an invalid recovery journal", async () => {
    const storage = new MemoryStorage();
    const installer = new PackageInstaller(storage, config, async () => files);
    await installer.install(pkg(), "opencode", "global");
    await storage.writeFile("workspace", ".ai_marketplace/opencode-agent-journal.json", Buffer.from("{}"));
    await assert.rejects(() => installer.listInstalledScope("workspace"), /Invalid OpenCode agent recovery journal/);
    assert.equal((await installer.listInstalledScope("global"))[0]?.id, "example");
  });
  it("keeps the committed installation if journal cleanup reports failure after deleting the journal", async () => {
    const storage = new MemoryStorage();
    storage.failAfter = { operation: "remove", path: ".ai_marketplace/opencode-agent-journal.json" };
    const installer = new PackageInstaller(storage, config, async () => files);
    const installed = await installer.install(pkg(), "opencode", "workspace");
    assert.equal((await installer.listInstalled())[0]?.id, installed.id);
    assert.equal(await storage.exists("workspace", ".opencode/agents/example.md"), true);
  });
  for (const operation of ["install", "update", "revert", "offload", "hotload", "uninstall"] as const) {
    it(`restores payload, discovery, and state after ${operation} fails`, async () => {
      const storage = new MemoryStorage();
      const installer = new PackageInstaller(storage, config, async () => files);
      let installed = operation === "install" ? undefined : await installer.install(pkg(), "opencode", "workspace");
      if (operation === "hotload") installed = await installer.offload(installed!);
      const before = [...storage.files].map(([key, value]) => [key, Buffer.from(value).toString("base64")]).sort();
      storage.failAfter = { operation: "writeFileAtomic", path: ".ai_marketplace/installed.json" };
      const snapshot = { ...pkg(), sourceRevision: "a".repeat(40) };
      const invoke = operation === "install" ? () => installer.install(pkg(), "opencode", "workspace")
        : operation === "update" ? () => installer.updateInstalled(pkg(), installed!)
        : operation === "revert" ? () => installer.revertInstalled(snapshot, installed!, snapshot.sourceRevision)
        : operation === "offload" ? () => installer.offload(installed!)
        : operation === "hotload" ? () => installer.hotload(installed!)
        : () => installer.uninstall(installed!);
      await assert.rejects(invoke, /Injected/);
      assert.deepEqual([...storage.files].map(([key, value]) => [key, Buffer.from(value).toString("base64")]).sort(), before);
    });
  }
  for (const failure of [
    { operation: "replaceDirectory", path: ".ai_marketplace/opencode/agents/example" },
    { operation: "writeFileAtomic", path: ".opencode/agents/example.md" }
  ]) {
    it(`restores an existing agent when ${failure.operation} fails`, async () => {
      const storage = new MemoryStorage();
      let contents = files;
      const installer = new PackageInstaller(storage, config, async () => contents);
      const installed = await installer.install(pkg(), "opencode", "workspace");
      const before = [...storage.files].map(([key, value]) => [key, Buffer.from(value).toString("base64")]).sort();
      contents = [...files, { relativePath: "resource.txt", content: Buffer.from("new resource") }];
      storage.failAfter = failure;
      await assert.rejects(() => installer.updateInstalled(pkg(), installed), /Injected/);
      assert.deepEqual([...storage.files].map(([key, value]) => [key, Buffer.from(value).toString("base64")]).sort(), before);
    });
  }
  it("validates platform entrypoints and filters unsupported combinations", () => {
    assert.equal(pkg().manifest.platformEntrypoints?.opencode, "opencode.md");
    assert.throws(() => validateMarketplaceManifest(manifest("../outside"), "test"), /unsafe/);
    const value = manifest(); value.package.platform_entrypoints = { opencode: "C:/outside" };
    assert.throws(() => validateMarketplaceManifest(value, "test"), /unsafe/);
    assert.equal(supportsPlatformScope(pkg(), "opencode", "workspace"), true);
    assert.equal(supportsPlatformScope({ ...pkg(), manifest: { ...pkg().manifest, type: "rule" } }, "opencode", "workspace"), false);
  });
  it("installs and restores agent discovery while protecting edited files", async () => {
    const storage = new MemoryStorage();
    const installer = new PackageInstaller(storage, config, async () => files);
    const installed = await installer.install(pkg(), "opencode", "workspace");
    const path = ".opencode/agents/example.md";
    assert.match(Buffer.from((await storage.readFile("workspace", path))!).toString(), /\/test\/workspace\/\.ai_marketplace\/opencode\/agents\/example/);
    const offloaded = await installer.offload(installed);
    assert.equal(await storage.exists("workspace", path), false);
    const updated = await installer.updateInstalled(pkg(), offloaded);
    const active = await installer.hotload(updated);
    await storage.writeFile("workspace", path, Buffer.from("user edit"));
    await assert.rejects(() => installer.uninstall(active), /modified/);
    assert.equal(Buffer.from((await storage.readFile("workspace", path))!).toString(), "user edit");
  });
  it("rejects unowned agent resources and missing or unsafe overrides", async () => {
    const storage = new MemoryStorage();
    const installer = new PackageInstaller(storage, config, async () => files);
    await storage.writeFile("workspace", ".ai_marketplace/opencode/agents/example/user.txt", Buffer.from("keep"));
    await assert.rejects(() => installer.install(pkg(), "opencode", "workspace"), /without matching marketplace ownership/);
    assert.equal(Buffer.from((await storage.readFile("workspace", ".ai_marketplace/opencode/agents/example/user.txt"))!).toString(), "keep");
    await assert.rejects(() => new PackageInstaller(new MemoryStorage(), config, async () => files.slice(0, 1)).install(pkg(), "opencode", "workspace"), /missing entrypoint/);
    const bad = manifest(); bad.package.platform_entrypoints = { opencode: "/outside" };
    assert.throws(() => validateMarketplaceManifest(bad, "test"), /unsafe/);
  });
  it("uses a global OpenCode skill path without touching workspace installs", async () => {
    const storage = new MemoryStorage();
    const skill = { ...pkg(), manifest: { ...pkg().manifest, type: "skill" as const, entrypoint: "SKILL.md", platformEntrypoints: undefined } };
    const installer = new PackageInstaller(storage, config, async () => [{ relativePath: "SKILL.md", content: Buffer.from("skill") }]);
    const installed = await installer.install(skill, "opencode", "global");
    assert.equal(installed.installedPath, ".config/opencode/skills/example");
    const offloaded = await installer.offload(installed);
    const active = await installer.hotload(offloaded);
    await installer.uninstall(active);
    assert.equal(await storage.exists("global", installed.installedPath), false);
  });
  it("refuses to modify a global install after its configuration root changes", async () => {
    class RootStorage extends MemoryStorage {
      public root = { identity: "a".repeat(64), isDefault: false };
      public openCodeConfigRoot() { return this.root; }
    }
    const storage = new RootStorage();
    const installer = new PackageInstaller(storage, config, async () => files);
    const installed = await installer.install(pkg(), "opencode", "global");
    assert.equal(installed.openCodeConfigRoot, "a".repeat(64));
    const before = [...storage.files].map(([key, value]) => [key, Buffer.from(value).toString("base64")]).sort();
    storage.root = { identity: "b".repeat(64), isDefault: false };
    await assert.rejects(() => installer.uninstall(installed), /configuration directory changed/);
    await assert.rejects(() => installer.updateInstalled(pkg(), installed), /configuration directory changed/);
    assert.deepEqual([...storage.files].map(([key, value]) => [key, Buffer.from(value).toString("base64")]).sort(), before);
  });
  it("protects MCP configuration when the recorded OpenCode root changes", async () => {
    class RootStorage extends MemoryStorage {
      public root = { identity: "a".repeat(64), isDefault: false };
      public openCodeConfigRoot() { return this.root; }
    }
    const storage = new RootStorage();
    const mcp = { ...pkg(), manifest: { ...pkg().manifest, type: "mcp" as const, entrypoint: ".mcp.json", platformEntrypoints: undefined, delivery: ["global"] as const } };
    const mcpFiles = [{ relativePath: ".mcp.json", content: Buffer.from('{"mcpServers":{"example":{"command":"node"}}}') }, { relativePath: "install.py", content: Buffer.from("") }, { relativePath: "uninstall.py", content: Buffer.from("") }];
    const installer = new PackageInstaller(storage, config, async () => mcpFiles, { run: async () => {} });
    const installed = await installer.install(mcp, "opencode", "global");
    assert.equal(installed.openCodeConfigRoot, "a".repeat(64));
    storage.root = { identity: "b".repeat(64), isDefault: false };
    await assert.rejects(() => installer.uninstall(installed), /configuration directory changed/);
    await assert.rejects(() => installer.updateInstalled(mcp, installed), /configuration directory changed/);
  });
  it("translates native MCP config and preserves unrelated JSON fields and ownership", () => {
    const mcp = { ...pkg(), manifest: { ...pkg().manifest, type: "mcp" as const, entrypoint: "mcp.json", platformEntrypoints: undefined } };
    const host = readMcpHostConfig(mcp, "opencode", [{ relativePath: "mcp.json", content: Buffer.from(JSON.stringify({ opencode: { mcp: { servers: { source: { type: "local", command: ["node", "server.js"] } } } } })) }]);
    const original = '{"model":"example","mcp":{"timeout":5,"servers":{"other":{"type":"local","command":["other"]}}}}';
    const next = editOpenCodeMcpServer(original, host.serverName, host.serverConfig)!;
    assert.deepEqual(JSON.parse(next).mcp.servers.example, { type: "local", command: ["node", "server.js"] });
    assert.equal(JSON.parse(next).model, "example");
    assert.throws(() => editOpenCodeMcpServer(next, "example", undefined, { type: "local", command: ["changed"] }), /changed/);
    assert.deepEqual(JSON.parse(editOpenCodeMcpServer(next, "example", undefined, host.serverConfig)!).mcp.servers.other, { type: "local", command: ["other"] });
  });
});
