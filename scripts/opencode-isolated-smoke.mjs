// Run with: node --experimental-transform-types scripts/opencode-isolated-smoke.mjs <opencode-executable> [xdg|opencode]
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { PackageInstaller } from "../packages/marketplace-core/out/index.js";
import { NodeMarketplaceStorage } from "../packages/marketplace-node-cli/src/nodeStorage.ts";

const executable = process.argv[2];
if (!executable) throw new Error("Pass the OpenCode executable path.");
const base = resolve(process.cwd());
const temp = await mkdtemp(join(base, ".opencode-smoke-"));
if (!temp.startsWith(`${base}${sep}.opencode-smoke-`)) throw new Error("Unsafe temporary directory.");
const work = join(temp, "workspace");
const user = join(temp, "user");
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => ["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS"].includes(key.toUpperCase())));
const mode = process.argv[3] ?? "opencode";
if (mode !== "xdg" && mode !== "opencode") throw new Error("Root mode must be xdg or opencode.");
Object.assign(env, { HOME: user, USERPROFILE: user, XDG_CONFIG_HOME: join(temp, "xdg"), XDG_DATA_HOME: join(temp, "data"), XDG_STATE_HOME: join(temp, "state"), XDG_CACHE_HOME: join(temp, "cache"), APPDATA: join(temp, "appdata"), LOCALAPPDATA: join(temp, "localappdata"), TEMP: join(temp, "temp"), TMP: join(temp, "temp"), ...(mode === "opencode" ? { OPENCODE_CONFIG_DIR: join(temp, "custom-opencode") } : {}) });
env.OPENCODE_PASSWORD = randomBytes(24).toString("hex");
const headers = { Authorization: `Basic ${Buffer.from(`opencode:${env.OPENCODE_PASSWORD}`).toString("base64")}` };
for (const path of [work, user, env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_STATE_HOME, env.XDG_CACHE_HOME, env.APPDATA, env.LOCALAPPDATA, env.TEMP]) await mkdir(path, { recursive: true });
const fixtureServer = join(temp, "fixture-server.cjs");
await writeFile(fixtureServer, `const rl=require('node:readline').createInterface({input:process.stdin}); rl.on('line',line=>{const x=JSON.parse(line); if(x.id===undefined)return; const result=x.method==='initialize'?{protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'marketplace-fixture',version:'1.0'}}:x.method==='tools/list'?{tools:[{name:'ping_fixture',description:'Benign fixture',inputSchema:{type:'object',properties:{}}}]}:x.method==='tools/call'?{content:[{type:'text',text:'pong'}]}:{}; console.log(JSON.stringify({jsonrpc:'2.0',id:x.id,result}));});`);
const source = { id: "test", label: "Test", provider: "github", host: "github.com", owner: "test", repository: "repo", branch: "main" };
const config = { repository: "test/repo", branch: "main", packageFolders: { skill: "Skills", command: "Commands", mcp: "Mcps", agent: "Agents", hook: "Hooks", rule: "Rules" }, platformPathOverrides: {}, defaultPlatform: "opencode" };
function pkg(id, type, entrypoint) { return { manifest: { id, qualifiedName: `@test/${id}`, name: `@test/${id}`, group: "test", type, version: "1.0.0", description: "Isolated fixture", platforms: ["opencode"], delivery: type === "mcp" ? ["global"] : ["workspace", "global"], entrypoint, tags: [] }, sourcePath: `/test/${id}`, manifestPath: `/test/${id}/ai_marketplace.yaml`, source, hotload: false }; }
const payloads = {
  agent: [{ relativePath: "agent.md", content: Buffer.from("---\ndescription: Marketplace isolated agent\nmode: all\n---\nFixture resource {{packageRoot}}\n") }],
  skill: [{ relativePath: "SKILL.md", content: Buffer.from("---\nname: marketplace-isolated-skill\ndescription: Isolated test skill\n---\n# Isolated test\n") }],
  mcp: [{ relativePath: ".mcp.json", content: Buffer.from(JSON.stringify({ opencode: { mcp: { servers: { fixture: { type: "local", command: [process.execPath, fixtureServer] } } } } })) }, { relativePath: "install.py", content: Buffer.from("") }, { relativePath: "uninstall.py", content: Buffer.from("") }],
  canonicalMcp: [{ relativePath: ".mcp.json", content: Buffer.from(JSON.stringify({ mcpServers: { fixture: { command: process.execPath, args: [fixtureServer] } } })) }, { relativePath: "install.py", content: Buffer.from("") }, { relativePath: "uninstall.py", content: Buffer.from("") }]
};
const installer = new PackageInstaller(new NodeMarketplaceStorage(work, user, env), config, async (item) => item.manifest.id.endsWith("mcp-canonical") ? payloads.canonicalMcp : payloads[item.manifest.type], { run: async () => {} });

try {
  await installer.install(pkg("marketplace-isolated-agent", "agent", "agent.md"), "opencode", "global");
  await installer.install(pkg("marketplace-isolated-skill", "skill", "SKILL.md"), "opencode", "global");
  await installer.install(pkg("marketplace-isolated-mcp-native", "mcp", ".mcp.json"), "opencode", "global");
  await installer.install(pkg("marketplace-isolated-mcp-canonical", "mcp", ".mcp.json"), "opencode", "global");
  console.log("Fixture agent, skill, and two MCPs installed through Marketplace.");
  console.log(`Config written: ${Boolean(await readFile(join(env.OPENCODE_CONFIG_DIR ?? join(env.XDG_CONFIG_HOME, "opencode"), "opencode.json"), "utf8"))} (${mode})`);
  const reservation = createServer();
  await new Promise((resolveListen, reject) => { reservation.once("error", reject); reservation.listen(0, "127.0.0.1", resolveListen); });
  const port = reservation.address().port;
  await new Promise((resolveClose, reject) => reservation.close((error) => error ? reject(error) : resolveClose()));
  const child = spawn(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: work, env, windowsHide: true, stdio: "ignore" });
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    let info;
    for (let attempt = 0; attempt < 60; attempt++) {
      if (child.exitCode !== null) throw new Error("OpenCode server exited before becoming ready.");
      try { const response = await fetch(`${baseUrl}/api/info`, { headers, signal: AbortSignal.timeout(500) }); if (response.ok) { info = await response.json(); break; } } catch { /* Wait for startup. */ }
      await delay(250);
    }
    if (!info || info.pid !== child.pid) throw new Error("Isolated OpenCode server failed identity check.");
    const query = `?${new URLSearchParams({ "location[directory]": work })}`;
    for (const endpoint of ["agent", "skill", "mcp"]) {
      let data;
      for (let attempt = 0; attempt < 20; attempt++) {
        const response = await fetch(`${baseUrl}/api/${endpoint}${query}`, { headers, signal: AbortSignal.timeout(15000) });
        if (!response.ok) throw new Error(`${endpoint} endpoint returned ${response.status}: ${await response.text()}`);
        const value = await response.json();
        data = value.data ?? value;
        const serialized = JSON.stringify(data);
        if (endpoint === "mcp" ? Array.isArray(data) && data.filter((item) => item.name.startsWith("marketplace-isolated-mcp-") && item.status?.status === "connected").length === 2 : serialized.includes(`marketplace-isolated-${endpoint}`)) break;
        await delay(500);
      }
      if (endpoint === "agent") {
        const agent = Array.isArray(data) && data.find((item) => item.id === "marketplace-isolated-agent");
        if (!agent || agent.mode !== "all" || !agent.system?.includes(".ai_marketplace/opencode/agents/marketplace-isolated-agent")) throw new Error(`Marketplace agent was not discovered with its resolved resource root; agent IDs: ${Array.isArray(data) ? data.map((item) => item.id).join(", ") : "unexpected response"}`);
        console.log("Agent discovered in mode all with its resource root.");
      } else if (endpoint === "skill") {
        if (!Array.isArray(data) || !data.some((item) => item.name === "marketplace-isolated-skill")) throw new Error(`Marketplace skill not discovered: ${JSON.stringify(data)}`);
        console.log("Skill discovered.");
      } else {
        console.log(`MCP status: ${JSON.stringify(data)}`);
        if (!Array.isArray(data) || data.filter((item) => item.name.startsWith("marketplace-isolated-mcp-") && item.status?.status === "connected").length !== 2) throw new Error("Marketplace MCP fixtures did not connect.");
      }
    }
  } finally {
    child.kill("SIGKILL");
    await Promise.race([new Promise((resolveExit) => child.once("exit", resolveExit)), delay(3000)]);
  }
} finally {
  await rm(temp, { recursive: true, force: true });
}
