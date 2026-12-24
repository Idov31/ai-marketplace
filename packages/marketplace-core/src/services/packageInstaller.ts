import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { type ManagedConfigContribution, type McpScriptAction, type PackageFile, type InstalledPackage, type MarketplacePackage, type MarketplaceConfig, type Platform, type InstallScope, type PackageMigrationSnapshot } from "../types/packages";
import { cloudInstallPath, codexAgentConfigRelativePath, installRelativePath, mcpPayloadRelativePath, offloadRelativePath, safeJoinRelative, stateRelativePath } from "./pathPlanning";
import { type HarnessProfileManager, type MarketplaceStorage, type McpScriptRunner } from "../ports";
import { uninstallTargetPaths } from "./installPlanning";
import { InstalledStateStore } from "./installedState";
import { filterPackageFilesForPlatform } from "./packageFiles";
import { matchesMigration } from "./migrationPlanning";
import { compareVersions } from "./versioning";
import {
  mcpConfigRelativePath,
  readClaudeHookConfig,
  readMcpHostConfig,
  removeClaudeHookConfig,
  removeCodexMcpServer,
  removeJsonMcpServer,
  upsertClaudeHookConfig,
  upsertCodexMcpServer,
  upsertJsonMcpServer,
  editOpenCodeMcpServer
} from "./mcpConfig";
import { assertMcpPackageScripts, mcpInstallScript, mcpScriptTimeoutMs, mcpUninstallScript } from "./mcpScripts";
import { repositoryIdentity } from "./repositoryUrl";
import { isRootManifestFile } from "./manifestSchema";
import { validateHarnessBundle } from "./harnessBundle";

const activeOpenCodeTransactions = new Set<string>();
const openCodeTransactionContext = new AsyncLocalStorage<string>();
const openCodeJournalPath = ".ai_marketplace/opencode-agent-journal.json";
const maxOpenCodeJournalBytes = 128 * 1024 * 1024;

export class PackageInstaller {
  public constructor(
    private readonly storage: MarketplaceStorage,
    private readonly config: MarketplaceConfig,
    private readonly fetchFiles: (pkg: MarketplacePackage) => Promise<readonly PackageFile[]>,
    private readonly mcpScriptRunner?: McpScriptRunner,
    private readonly harnessProfileManager?: HarnessProfileManager
  ) {}

  public async listInstalled(): Promise<readonly InstalledPackage[]> {
    return [...await this.listInstalledScope("workspace"), ...await this.listInstalledScope("global")];
  }

  public async listInstalledScope(scope: "workspace" | "global"): Promise<readonly InstalledPackage[]> {
    const read = async (): Promise<readonly InstalledPackage[]> => {
      await this.recoverOpenCodeAgent(scope);
      await this.recoverMigration(scope);
      return (await this.stateStore(scope).read()).packages;
    };
    return this.storage.withRecoveryLock ? this.storage.withRecoveryLock(scope, read) : read();
  }

  public async install(pkg: MarketplacePackage, platform: Platform, scope: InstallScope): Promise<InstalledPackage> {
    await this.recoverOpenCodeAgent(pkg.manifest.type === "mcp" ? "global" : scope);
    if (platform === "opencode" && pkg.manifest.type === "agent" && scope !== "cloud") return this.withOpenCodeAgentRollback(scope, pkg.manifest.id, () => this.installInternal(pkg, platform, scope));
    return this.installInternal(pkg, platform, scope);
  }

  private async installInternal(pkg: MarketplacePackage, platform: Platform, scope: InstallScope): Promise<InstalledPackage> {
    if (platform === "opencode" && (scope === "cloud" || !["skill", "agent", "mcp"].includes(pkg.manifest.type) || (pkg.manifest.type === "mcp" && scope !== "global"))) throw new Error("OpenCode supports workspace/global skills and agents, and global MCP packages.");
    if (platform === "deepseek-harness") {
      this.assertHarnessDelivery(pkg, scope);
      if (pkg.manifest.type !== "skill" && pkg.manifest.type !== "rule") return this.installHarnessBundle(pkg);
      const files = await this.fetchFiles(pkg);
      this.assertHarnessDocument(pkg, files);
      if (pkg.manifest.type === "rule") {
        if (!this.harnessProfileManager) throw new Error("This host cannot activate DeepSeek Harness rules.");
        await this.harnessProfileManager.ensureBridge(this.config.deepseekHarnessProfile ?? "web");
      }
    }
    if (pkg.manifest.type === "mcp") {
      return this.installMcp(pkg, platform, "install");
    }
    if (pkg.manifest.type === "hook" && platform === "claude") {
      return this.installClaudeHook(pkg, scope);
    }
    const installPath = scope === "cloud"
      ? cloudInstallPath(platform, pkg.manifest.type, pkg.manifest.id)
      : installRelativePath(platform, pkg.manifest.type, pkg.manifest.id, this.config.platformPathOverrides, scope);
    let managedConfig: ManagedConfigContribution | undefined;
    if (scope !== "cloud") {
      await this.assertNoInstallCollision(pkg, platform, scope, installPath);
      const downloaded = await this.fetchFiles(pkg);
      this.assertEntrypoints(pkg, downloaded);
      const files = filterPackageFilesForPlatform(downloaded, platform);
      if (platform === "opencode" && pkg.manifest.type === "agent") {
        managedConfig = await this.openCodeAgentContribution(pkg, scope, installPath, files);
        await this.assertOpenCodeAgentAvailable(pkg, scope, managedConfig);
      }
      managedConfig ??= codexAgentContribution(pkg, platform, files, this.config);
      await this.assertCodexAgentConfigAvailable(pkg, scope, installPath, managedConfig);
      await this.replacePackage(scope, installPath, files, pkg, platform);
      if (managedConfig?.kind === "opencode-agent") await this.writeOpenCodeAgent(scope, installPath, managedConfig);
    }

    const installed: InstalledPackage = {
      id: pkg.manifest.id,
      type: pkg.manifest.type,
      platform,
      scope,
      version: pkg.manifest.version,
      sourceRepo: sourceRepository(pkg),
      sourceBranch: pkg.source.branch,
      sourcePath: pkg.sourcePath,
      ...sourceMetadata(pkg),
      ...(platform === "opencode" && scope === "global" && this.storage.openCodeConfigRoot ? { openCodeConfigRoot: this.storage.openCodeConfigRoot().identity } : {}),
      ...(managedConfig === undefined ? {} : { managedConfig }),
      ...(platform === "deepseek-harness" && pkg.manifest.type === "rule" ? { harnessProfile: this.config.deepseekHarnessProfile ?? "web" } : {}),
      installedPath: installPath,
      installedAt: new Date().toISOString()
    };
    await this.stateStore(scope).upsert(installed);
    return installed;
  }

  public async update(pkg: MarketplacePackage, platform: Platform, scope: InstallScope): Promise<InstalledPackage> {
    return this.install(pkg, platform, scope);
  }

  public async updateInstalled(pkg: MarketplacePackage, installed: InstalledPackage): Promise<InstalledPackage> {
    await this.recoverOpenCodeAgent(installed.scope);
    this.assertOpenCodeConfigRoot(installed);
    if (installed.platform === "opencode" && installed.type === "agent") return this.withOpenCodeAgentRollback(installed.scope, installed.id, () => this.updateInstalledInternal(pkg, installed));
    return this.updateInstalledInternal(pkg, installed);
  }

  private async updateInstalledInternal(pkg: MarketplacePackage, installed: InstalledPackage): Promise<InstalledPackage> {
    if (installed.harnessBundle) {
      this.assertHarnessBundleSource(pkg, installed);
      return this.installHarnessBundle(pkg, installed);
    }
    if (pkg.manifest.type === "mcp") {
      return this.installMcp(pkg, installed.platform, "update", installed.installedAt, installed, true, (updated) => ({
        ...updated,
        autoUpdate: undefined,
        autoUpdateChangedAt: undefined,
        revertedAt: undefined,
        revertedFromVersion: undefined
      }));
    }
    const updated = await this.mutateInstalled(pkg, installed);
    const current: InstalledPackage = {
      ...updated,
      autoUpdate: undefined,
      autoUpdateChangedAt: undefined,
      revertedAt: undefined,
      revertedFromVersion: undefined
    };
    await this.stateStore(installed.scope).upsert(current);
    return current;
  }

  public async revertInstalled(pkg: MarketplacePackage, installed: InstalledPackage, expectedRevision: string): Promise<InstalledPackage> {
    await this.recoverOpenCodeAgent(installed.scope);
    this.assertOpenCodeConfigRoot(installed);
    if (installed.platform === "opencode" && installed.type === "agent") return this.withOpenCodeAgentRollback(installed.scope, installed.id, () => this.revertInstalledInternal(pkg, installed, expectedRevision));
    return this.revertInstalledInternal(pkg, installed, expectedRevision);
  }

  private async revertInstalledInternal(pkg: MarketplacePackage, installed: InstalledPackage, expectedRevision: string): Promise<InstalledPackage> {
    if (pkg.sourceRevision === undefined || pkg.sourceRevision !== expectedRevision) {
      throw new Error("Rollback snapshot revision does not match the current manifest previous_version.");
    }
    if (installed.harnessBundle) {
      this.assertHarnessBundleSource(pkg, installed);
      return this.installHarnessBundle(pkg, installed, true);
    }
    this.assertCompatibleRollback(pkg, installed);
    if (pkg.manifest.type === "mcp") {
      return this.installMcp(pkg, installed.platform, "revert", installed.installedAt, installed, true, (updated) => ({
        ...updated,
        autoUpdate: false,
        autoUpdateChangedAt: new Date().toISOString(),
        revertedAt: new Date().toISOString(),
        revertedFromVersion: installed.version
      }));
    }
    const updated = await this.mutateInstalled(pkg, installed);
    const reverted: InstalledPackage = {
      ...updated,
      autoUpdate: false,
      autoUpdateChangedAt: new Date().toISOString(),
      revertedAt: new Date().toISOString(),
      revertedFromVersion: installed.version
    };
    await this.stateStore(installed.scope).upsert(reverted);
    return reverted;
  }

  /** Replaces an explicitly declared predecessor while preserving its target and user metadata. */
  public async migrateInstalled(pkg: MarketplacePackage, predecessor: InstalledPackage): Promise<InstalledPackage> {
    await this.recoverOpenCodeAgent(predecessor.scope);
    if (predecessor.platform === "opencode") throw new Error("OpenCode package identity migrations are not supported; uninstall the predecessor before installing the destination.");
    if (!(pkg.manifest.migrations ?? []).some((migration) => matchesMigration(pkg, migration, predecessor))) {
      throw new Error("Destination package does not declare the selected predecessor.");
    }
    if (pkg.manifest.type !== predecessor.type || !pkg.manifest.platforms.includes(predecessor.platform)
      || !pkg.manifest.delivery.includes(predecessor.scope) || compareVersions(pkg.manifest.version, predecessor.version) < 0) {
      throw new Error("Destination package is not compatible with the selected predecessor installation.");
    }
    if (predecessor.harnessBundle) return this.migrateHarnessBundle(pkg, predecessor);
    if (predecessor.platform === "codex" && predecessor.type === "agent") {
      throw new Error("Codex agent identity migrations are not yet supported; uninstall the predecessor before installing the destination.");
    }
    if (!isCanonicalInstalledPath(predecessor, this.config)) throw new Error("Installed predecessor uses an unexpected managed path.");
    const files = await this.fetchFiles(pkg);
    assertMcpPackageScripts(pkg, files);
    this.assertEntrypoints(pkg, files);
    const offloaded = predecessor.installedPath.startsWith(".offload/");
    const targetPath = predecessor.type === "mcp"
      ? predecessor.installedPath
      : predecessor.scope === "cloud"
        ? cloudInstallPath(predecessor.platform, predecessor.type, pkg.manifest.id)
        : offloaded
          ? offloadRelativePath(predecessor.platform, predecessor.type, pkg.manifest.id)
          : installRelativePath(predecessor.platform, predecessor.type, pkg.manifest.id, this.config.platformPathOverrides);
    await this.assertMigrationDestinationAvailable(pkg, predecessor, targetPath);

    const operationId = randomUUID();
    const journalPath = migrationJournalPath();
    const backupRoot = `.ai_marketplace/migrations/${operationId}`;
    const payloadBackup = predecessor.scope === "cloud" || predecessor.type === "mcp" ? undefined : `${backupRoot}/payload`;
    const configPath = migrationConfigPath(predecessor);
    const configBackup = configPath ? `${backupRoot}/config` : undefined;
    const existingConfig = configPath ? await this.readOptionalText(predecessor.scope, configPath) : undefined;
    const nextConfig = !configPath ? undefined : predecessor.type === "mcp"
      ? this.migratedMcpConfig(pkg, predecessor, files, existingConfig)
      : this.migratedClaudeHookConfig(pkg, predecessor, files, existingConfig);
    if (predecessor.type === "mcp") {
      const destinationPayload = mcpPayloadRelativePath(predecessor.platform, pkg.source.id, pkg.manifest.id);
      if (await this.storage.exists("global", destinationPayload) && predecessor.managedPayloadPath !== destinationPayload) {
        throw new Error(`Managed MCP payload path '${destinationPayload}' already exists without matching installed ownership.`);
      }
    }
    const now = new Date().toISOString();
    const next = this.migratedRecord(pkg, predecessor, targetPath, now, files);
    const journal: MigrationJournal = { operationId, previous: migrationJournalPrevious(predecessor), next: migrationJournalNext(next), targetPath, payloadBackup, configPath, configBackup };
    await this.writeText(predecessor.scope, journalPath, `${JSON.stringify(journal, null, 2)}\n`);

    let preparedMcpPayload: PreparedMcpPayload | undefined;
    let stateCommitted = false;
    try {
      if (predecessor.type === "mcp") {
        if (predecessor.managedPayloadPath) {
          await this.runMcpScript(predecessor.managedPayloadPath, mcpUninstallScript, "migrate", predecessor.platform);
        }
        preparedMcpPayload = await this.prepareMcpPayload(pkg, predecessor.platform, files, "migrate", predecessor.managedPayloadPath);
      }
      if (configPath) {
        if (await this.storage.exists(predecessor.scope, configPath)) await this.storage.move(predecessor.scope, configPath, configBackup!);
      }
      if (payloadBackup && await this.storage.exists(predecessor.scope, predecessor.installedPath)) {
        await this.storage.move(predecessor.scope, predecessor.installedPath, payloadBackup);
      }
      if (nextConfig !== undefined && configPath) await this.writeText(predecessor.scope, configPath, nextConfig);
      if (predecessor.scope !== "cloud" && predecessor.type !== "mcp") {
        await this.replacePackage(predecessor.scope, targetPath, filterPackageFilesForPlatform(files, predecessor.platform), pkg, predecessor.platform);
      }
      await this.stateStore(predecessor.scope).replace(predecessor, next);
      stateCommitted = true;
      if (predecessor.type === "mcp" && preparedMcpPayload) {
        if (predecessor.managedPayloadPath && predecessor.managedPayloadPath !== preparedMcpPayload.path) {
          await this.storage.remove("global", predecessor.managedPayloadPath).catch(() => undefined);
        }
        await this.commitMcpPayload(preparedMcpPayload);
      }
      await this.storage.remove(predecessor.scope, backupRoot).catch(() => undefined);
      await this.storage.remove(predecessor.scope, journalPath).catch(() => undefined);
      return next;
    } catch (error) {
      if (preparedMcpPayload && !stateCommitted) await this.rollbackMcpPayload(preparedMcpPayload).catch(() => undefined);
      await this.rollbackMigration(journal).catch(() => undefined);
      throw error;
    }
  }

  private async mutateInstalled(pkg: MarketplacePackage, installed: InstalledPackage): Promise<InstalledPackage> {
    let updated: InstalledPackage;
    if (pkg.manifest.type === "hook" && installed.platform === "claude") {
      updated = isOffloaded(installed)
        ? await this.updateOffloadedClaudeHook(pkg, installed)
        : await this.installClaudeHook(pkg, installed.scope, installed.installedAt, installed, false);
    } else {
      if (installed.scope !== "cloud") {
        const downloaded = await this.fetchFiles(pkg);
        this.assertEntrypoints(pkg, downloaded);
        const files = filterPackageFilesForPlatform(downloaded, installed.platform);
        if (installed.platform === "deepseek-harness" && (installed.type === "skill" || installed.type === "rule")) {
          this.assertHarnessDocument(pkg, files);
          if (installed.type === "rule") await this.harnessProfileManager?.ensureBridge(installed.harnessProfile ?? "web");
        }
        const managedConfig = installed.platform === "opencode" && installed.type === "agent"
          ? await this.openCodeAgentContribution(pkg, installed.scope, installRelativePath("opencode", "agent", installed.id, this.config.platformPathOverrides, installed.scope), files)
          : codexAgentContribution(pkg, installed.platform, files, this.config);
        if (managedConfig?.kind === "opencode-agent") await this.assertOpenCodeAgentAvailable(pkg, installed.scope, managedConfig, installed);
        await this.assertCodexAgentConfigAvailable(pkg, installed.scope, installed.installedPath, managedConfig, installed);
        await this.replacePackage(installed.scope, installed.installedPath, files, pkg, installed.platform);
        if (managedConfig?.kind === "opencode-agent" && !isOffloaded(installed)) await this.writeOpenCodeAgent(installed.scope, installed.installedPath, managedConfig);
        updated = {
          ...installed,
          version: pkg.manifest.version,
          sourceRepo: sourceRepository(pkg),
          sourceBranch: pkg.source.branch,
          sourcePath: pkg.sourcePath,
          ...sourceMetadata(pkg),
          ...(managedConfig === undefined ? {} : { managedConfig })
        };
        return updated;
      }
      updated = {
        ...installed,
        version: pkg.manifest.version,
        sourceRepo: sourceRepository(pkg),
        sourceBranch: pkg.source.branch,
        sourcePath: pkg.sourcePath,
        ...sourceMetadata(pkg)
      };
    }
    return updated;
  }

  public async uninstall(installed: InstalledPackage): Promise<void> {
    await this.recoverOpenCodeAgent(installed.scope);
    this.assertOpenCodeConfigRoot(installed);
    if (installed.platform === "opencode" && installed.type === "agent") return this.withOpenCodeAgentRollback(installed.scope, installed.id, () => this.uninstallInternal(installed));
    return this.uninstallInternal(installed);
  }

  private async uninstallInternal(installed: InstalledPackage): Promise<void> {
    if (installed.platform === "opencode" && !isCanonicalInstalledPath(installed, this.config)) throw new Error("OpenCode package has an unexpected managed path.");
    if (installed.harnessBundle) {
      await this.uninstallHarnessBundle(installed);
      return;
    }
    if (installed.type === "mcp") {
      await this.uninstallMcp(installed);
      return;
    }
    if (installed.type === "hook" && installed.platform === "claude") {
      await this.uninstallClaudeHook(installed);
      return;
    }
    if (installed.scope !== "cloud") {
      await this.assertOpenCodeAgentUnmodified(installed);
      await this.assertManagedCodexAgentConfigUnmodified(installed);
      for (const path of uninstallTargetPaths(installed, this.config)) {
        await this.deleteRelativeDirectory(installed.scope, path);
      }
    }
    await this.stateStore(installed.scope).remove(installed.id, installed.platform, installed.scope, installed.sourceId);
  }

  public async offload(installed: InstalledPackage): Promise<InstalledPackage> {
    await this.recoverOpenCodeAgent(installed.scope);
    this.assertOpenCodeConfigRoot(installed);
    if (installed.platform === "opencode" && installed.type === "agent") return this.withOpenCodeAgentRollback(installed.scope, installed.id, () => this.offloadInternal(installed));
    return this.offloadInternal(installed);
  }

  private async offloadInternal(installed: InstalledPackage): Promise<InstalledPackage> {
    if (installed.platform === "opencode" && !isCanonicalInstalledPath(installed, this.config)) throw new Error("OpenCode package has an unexpected managed path.");
    if (installed.harnessBundle) return this.offloadHarnessBundle(installed);
    if (installed.scope === "cloud") {
      throw new Error("Cloud packages cannot be offloaded.");
    }
    if (installed.type === "mcp") {
      throw new Error("MCP packages cannot be offloaded.");
    }
    if (installed.type === "hook" && installed.platform === "claude") {
      await this.removeClaudeHookContribution(installed);
    }
    await this.assertManagedCodexAgentConfigUnmodified(installed);
    await this.assertOpenCodeAgentUnmodified(installed);
    const offloadPath = offloadRelativePath(installed.platform, installed.type, installed.id);
    await this.moveDirectory(installed.scope, installed.installedPath, offloadPath);
    if (installed.managedConfig?.kind === "codex-agent") {
      await this.deleteRelativeDirectory(installed.scope, installed.managedConfig.configPath);
    }
    if (installed.managedConfig?.kind === "opencode-agent") await this.deleteRelativeDirectory(installed.scope, installed.managedConfig.configPath);
    const moved = {
      ...installed,
      installedPath: offloadPath,
      hotloaded: false,
      offloadRequestedAt: new Date().toISOString()
    };
    await this.stateStore(installed.scope).upsert(moved);
    return moved;
  }

  public async hotload(installed: InstalledPackage): Promise<InstalledPackage> {
    await this.recoverOpenCodeAgent(installed.scope);
    this.assertOpenCodeConfigRoot(installed);
    if (installed.platform === "opencode" && installed.type === "agent") return this.withOpenCodeAgentRollback(installed.scope, installed.id, () => this.hotloadInternal(installed));
    return this.hotloadInternal(installed);
  }

  private async hotloadInternal(installed: InstalledPackage): Promise<InstalledPackage> {
    if (installed.platform === "opencode" && !isCanonicalInstalledPath(installed, this.config)) throw new Error("OpenCode package has an unexpected managed path.");
    if (installed.harnessBundle) return this.hotloadHarnessBundle(installed);
    if (installed.scope === "cloud") {
      throw new Error("Cloud packages cannot be hotloaded.");
    }
    if (installed.type === "mcp") {
      throw new Error("MCP packages cannot be hotloaded.");
    }
    if (installed.platform === "deepseek-harness" && installed.type === "rule") {
      if (!this.harnessProfileManager) throw new Error("This host cannot activate DeepSeek Harness rules.");
      await this.harnessProfileManager.ensureBridge(installed.harnessProfile ?? "web");
    }
    if (installed.type === "hook" && installed.platform === "claude") {
      await this.restoreClaudeHookContribution(installed);
    }
    await this.assertManagedCodexAgentConfigUnmodified(installed);
    const activePath = installRelativePath(installed.platform, installed.type, installed.id, this.config.platformPathOverrides, installed.scope);
    if (installed.managedConfig?.kind === "opencode-agent" && await this.storage.exists(installed.scope, installed.managedConfig.configPath)) throw new Error("OpenCode agent discovery file already exists.");
    if (installed.managedConfig?.kind === "codex-agent" && await this.storage.exists(installed.scope, installed.managedConfig.configPath)) {
      throw new Error(`Codex agent config '${installed.managedConfig.configPath}' already exists while the package is offloaded.`);
    }
    await this.moveDirectory(installed.scope, installed.installedPath, activePath);
    if (installed.managedConfig?.kind === "codex-agent") {
      await this.materializeCodexAgentConfig(installed.scope, activePath, installed.id, installed.managedConfig);
    }
    if (installed.managedConfig?.kind === "opencode-agent") await this.writeOpenCodeAgent(installed.scope, activePath, installed.managedConfig);
    const moved = {
      ...installed,
      installedPath: activePath,
      hotloaded: true,
      hotloadRequestedAt: new Date().toISOString()
    };
    await this.stateStore(installed.scope).upsert(moved);
    return moved;
  }

  private assertHarnessDelivery(pkg: MarketplacePackage, scope: InstallScope): void {
    if (!pkg.manifest.platforms.includes("deepseek-harness") || !pkg.manifest.delivery.includes(scope) || scope === "cloud") {
      throw new Error(`DeepSeek Harness package '${pkg.manifest.id}' does not support ${scope} delivery.`);
    }
    if (scope === "workspace" && pkg.manifest.type !== "skill" && pkg.manifest.type !== "rule") {
      throw new Error(`DeepSeek Harness ${pkg.manifest.type} packages require global profile delivery.`);
    }
  }

  private assertHarnessDocument(pkg: MarketplacePackage, files: readonly PackageFile[]): void {
    const entry = files.find((file) => file.relativePath === pkg.manifest.entrypoint);
    if (!entry || !pkg.manifest.entrypoint.toLowerCase().endsWith(".md")) {
      throw new Error(`DeepSeek Harness ${pkg.manifest.type} package '${pkg.manifest.id}' requires a Markdown entrypoint.`);
    }
    if (pkg.manifest.type === "skill" && pkg.manifest.entrypoint !== "SKILL.md") {
      throw new Error(`DeepSeek Harness skill '${pkg.manifest.id}' must use SKILL.md as its entrypoint.`);
    }
    if (pkg.manifest.type === "rule" && pkg.manifest.entrypoint !== "RULE.md") {
      throw new Error(`DeepSeek Harness rule '${pkg.manifest.id}' must use RULE.md as its entrypoint.`);
    }
  }

  private assertHarnessBundleSource(pkg: MarketplacePackage, installed: InstalledPackage): void {
    if (installed.platform !== "deepseek-harness" || installed.scope !== "global"
      || pkg.source.id !== installed.sourceId || pkg.manifest.qualifiedName !== installed.qualifiedName
      || pkg.manifest.id !== installed.id || pkg.manifest.type !== installed.type
      || sourceRepository(pkg) !== installed.sourceRepo || pkg.source.branch !== installed.sourceBranch
      || pkg.sourcePath !== installed.sourcePath || !isCanonicalInstalledPath(installed, this.config)) {
      throw new Error("DeepSeek Harness bundle source or installed path does not match Marketplace ownership.");
    }
  }

  private async migrateHarnessBundle(pkg: MarketplacePackage, predecessor: InstalledPackage): Promise<InstalledPackage> {
    this.assertHarnessDelivery(pkg, "global");
    if (!this.harnessProfileManager || !predecessor.harnessBundle || !isCanonicalInstalledPath(predecessor, this.config)) {
      throw new Error("DeepSeek Harness bundle migration requires a valid owned profile installation.");
    }
    await this.assertHarnessBundleUnmodified(predecessor);
    const files = filterPackageFilesForPlatform(await this.fetchFiles(pkg), "deepseek-harness").filter((file) => !isRootManifestFile(file.relativePath));
    const bundle = validateHarnessBundle(pkg, files);
    const offloaded = isOffloaded(predecessor);
    const targetPath = offloaded ? offloadRelativePath("deepseek-harness", pkg.manifest.type, pkg.manifest.id)
      : installRelativePath("deepseek-harness", pkg.manifest.type, pkg.manifest.id, this.config.platformPathOverrides);
    await this.assertMigrationDestinationAvailable(pkg, predecessor, targetPath);
    const profile = predecessor.harnessBundle.profile;
    const backupPath = `${predecessor.installedPath}.backup-${randomUUID()}`;
    if (predecessor.type === "mcp") await this.runMcpScript(predecessor.installedPath, mcpUninstallScript, "migrate", "deepseek-harness");
    await this.storage.move("global", predecessor.installedPath, backupPath);
    let removed = false;
    let added = false;
    let destinationPresetRootAdded = false;
    try {
      if (!offloaded) {
        await this.harnessProfileManager.remove(profile, predecessor.harnessBundle.name, predecessor.installedPath);
        removed = true;
        if (predecessor.harnessBundle.presetRoot) {
          await this.removeHarnessPresetRoot(this.harnessProfileManager, profile, predecessor.installedPath, predecessor.harnessBundle.presetRoot);
        }
      }
      await this.replaceDirectory("global", targetPath, files);
      if (pkg.manifest.type === "mcp") await this.runMcpScript(targetPath, mcpInstallScript, "migrate", "deepseek-harness");
      if (!offloaded) {
        await this.harnessProfileManager.add(profile, bundle.name, targetPath);
        added = true;
        if (bundle.presetRoot) {
          await this.addHarnessPresetRoot(this.harnessProfileManager, profile, targetPath, bundle.presetRoot, false);
          destinationPresetRootAdded = true;
        }
      }
      const migrated: InstalledPackage = {
        ...predecessor,
        id: pkg.manifest.id, type: pkg.manifest.type, version: pkg.manifest.version,
        sourceRepo: sourceRepository(pkg), sourceBranch: pkg.source.branch, sourcePath: pkg.sourcePath,
        ...sourceMetadata(pkg), installedPath: targetPath,
        harnessBundle: { profile, name: bundle.name, contentSha256: bundle.contentSha256,
          ...(bundle.presetRoot ? { presetRoot: bundle.presetRoot } : {}),
          files: files.map((file) => ({ path: file.relativePath, sha256: sha256(file.content) })) },
        migrationHistory: [...(predecessor.migrationHistory ?? []), {
          migratedAt: new Date().toISOString(), from: migrationSnapshot(predecessor), to: migrationSnapshotForPackage(pkg)
        }]
      };
      await this.stateStore("global").replace(predecessor, migrated);
      await this.storage.remove("global", backupPath).catch(() => undefined);
      return migrated;
    } catch (error) {
      if (added) await this.harnessProfileManager.remove(profile, bundle.name, targetPath).catch(() => undefined);
      if (destinationPresetRootAdded && bundle.presetRoot) await this.removeHarnessPresetRoot(this.harnessProfileManager, profile, targetPath, bundle.presetRoot).catch(() => undefined);
      await this.storage.remove("global", targetPath).catch(() => undefined);
      await this.storage.move("global", backupPath, predecessor.installedPath).catch(() => undefined);
      if (predecessor.type === "mcp") await this.runMcpScript(predecessor.installedPath, mcpInstallScript, "update", "deepseek-harness").catch(() => undefined);
      if (removed) {
        await this.harnessProfileManager.add(profile, predecessor.harnessBundle.name, predecessor.installedPath).catch(() => undefined);
        if (predecessor.harnessBundle.presetRoot) await this.addHarnessPresetRoot(this.harnessProfileManager, profile, predecessor.installedPath, predecessor.harnessBundle.presetRoot, true).catch(() => undefined);
      }
      throw error;
    }
  }

  private async installHarnessBundle(pkg: MarketplacePackage, previous?: InstalledPackage, revert = false): Promise<InstalledPackage> {
    this.assertHarnessDelivery(pkg, "global");
    const manager = this.harnessProfileManager;
    if (!manager) throw new Error("This host cannot manage DeepSeek Harness profiles.");
    if (previous) await this.assertHarnessBundleUnmodified(previous);
    const files = filterPackageFilesForPlatform(await this.fetchFiles(pkg), "deepseek-harness").filter((file) => !isRootManifestFile(file.relativePath));
    const bundle = validateHarnessBundle(pkg, files);
    const profile = previous?.harnessBundle?.profile ?? this.config.deepseekHarnessProfile ?? "web";
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(profile)) throw new Error("Invalid DeepSeek Harness profile name.");
    const activePath = installRelativePath("deepseek-harness", pkg.manifest.type, pkg.manifest.id, this.config.platformPathOverrides);
    const targetPath = previous?.installedPath.startsWith(".offload/")
      ? offloadRelativePath("deepseek-harness", pkg.manifest.type, pkg.manifest.id) : activePath;
    await this.assertNoInstallCollision(pkg, "deepseek-harness", "global", targetPath);
    const allInstalled = await this.listInstalled();
    if (allInstalled.some((item) => !(previous && item.id === previous.id && item.sourceId === previous.sourceId
      && item.platform === previous.platform && item.scope === previous.scope)
      && item.harnessBundle?.profile === profile && item.harnessBundle.name === bundle.name)) {
      throw new Error(`DeepSeek Harness bundle '${bundle.name}' is already owned by another Marketplace package.`);
    }
    if (!previous && await this.storage.exists("global", targetPath)) {
      throw new Error(`DeepSeek Harness bundle path '${targetPath}' exists without Marketplace ownership.`);
    }
    const backupPath = `${targetPath}.backup-${randomUUID()}`;
    const hadPrevious = previous !== undefined && await this.storage.exists("global", targetPath);
    if (hadPrevious) await this.storage.move("global", targetPath, backupPath);
    let added = false;
    let lifecycleInstalled = false;
    let presetRootAdded = false;
    try {
      await this.replaceDirectory("global", targetPath, files);
      if (pkg.manifest.type === "mcp") {
        await this.runMcpScript(targetPath, mcpInstallScript, previous ? revert ? "revert" : "update" : "install", "deepseek-harness");
        lifecycleInstalled = true;
      }
      if (!targetPath.startsWith(".offload/")) {
        if (previous?.harnessBundle?.presetRoot && previous.harnessBundle.presetRoot !== bundle.presetRoot) {
          await this.removeHarnessPresetRoot(manager, profile, targetPath, previous.harnessBundle.presetRoot);
        }
        if (previous?.harnessBundle && previous.harnessBundle.name !== bundle.name) {
          await manager.remove(profile, previous.harnessBundle.name, targetPath);
        }
        await manager.add(profile, bundle.name, targetPath);
        added = true;
        if (bundle.presetRoot) {
          await this.addHarnessPresetRoot(manager, profile, targetPath, bundle.presetRoot,
            previous?.harnessBundle?.presetRoot === bundle.presetRoot);
          presetRootAdded = true;
        }
      }
      const installed: InstalledPackage = {
        id: pkg.manifest.id, type: pkg.manifest.type, platform: "deepseek-harness", scope: "global",
        version: pkg.manifest.version, sourceRepo: sourceRepository(pkg), sourceBranch: pkg.source.branch,
        sourcePath: pkg.sourcePath, ...sourceMetadata(pkg), installedPath: targetPath,
        installedAt: previous?.installedAt ?? new Date().toISOString(),
        harnessBundle: {
          profile, name: bundle.name, contentSha256: bundle.contentSha256,
          ...(bundle.presetRoot ? { presetRoot: bundle.presetRoot } : {}),
          files: files.map((file) => ({ path: file.relativePath, sha256: sha256(file.content) }))
        },
        ...(previous?.hotloaded === undefined ? {} : { hotloaded: previous.hotloaded }),
        ...(revert ? { autoUpdate: false, autoUpdateChangedAt: new Date().toISOString(), revertedAt: new Date().toISOString(), revertedFromVersion: previous!.version } : {})
      };
      await this.stateStore("global").upsert(installed);
      if (hadPrevious) await this.storage.remove("global", backupPath).catch(() => undefined);
      return installed;
    } catch (error) {
      if (added) await manager.remove(profile, bundle.name, targetPath).catch(() => undefined);
      if (presetRootAdded && bundle.presetRoot) await this.removeHarnessPresetRoot(manager, profile, targetPath, bundle.presetRoot).catch(() => undefined);
      if (lifecycleInstalled && !hadPrevious) await this.runMcpScript(targetPath, mcpUninstallScript, "uninstall", "deepseek-harness").catch(() => undefined);
      await this.storage.remove("global", targetPath).catch(() => undefined);
      if (hadPrevious) {
        await this.storage.move("global", backupPath, targetPath).catch(() => undefined);
        if (previous?.type === "mcp") await this.runMcpScript(targetPath, mcpInstallScript, "update", "deepseek-harness").catch(() => undefined);
        if (previous?.harnessBundle && !previous.installedPath.startsWith(".offload/")) {
          await manager.add(profile, previous.harnessBundle.name, targetPath).catch(() => undefined);
        }
        if (previous?.harnessBundle?.presetRoot && !previous.installedPath.startsWith(".offload/")) {
          await this.addHarnessPresetRoot(manager, profile, targetPath, previous.harnessBundle.presetRoot, true).catch(() => undefined);
        }
      }
      throw error;
    }
  }

  private async assertHarnessBundleUnmodified(installed: InstalledPackage): Promise<void> {
    const bundle = installed.harnessBundle;
    if (!bundle || installed.platform !== "deepseek-harness" || installed.scope !== "global") {
      throw new Error("Invalid DeepSeek Harness bundle ownership metadata.");
    }
    if (!this.storage.listFiles) throw new Error("This host cannot verify DeepSeek Harness bundle ownership.");
    const actualPaths = (await this.storage.listFiles("global", installed.installedPath)).map((path) => safeJoinRelative(path)).sort();
    const ownedPaths = bundle.files.map((file) => safeJoinRelative(file.path)).sort();
    if (actualPaths.length !== ownedPaths.length || actualPaths.some((path, index) => path !== ownedPaths[index])) {
      throw new Error(`DeepSeek Harness bundle '${bundle.name}' contains unowned or missing files.`);
    }
    for (const file of bundle.files) {
      const relativePath = safeJoinRelative(installed.installedPath, file.path);
      const content = await this.storage.readFile("global", relativePath);
      if (!content || sha256(content) !== file.sha256) {
        throw new Error(`DeepSeek Harness bundle '${bundle.name}' was modified after installation.`);
      }
    }
  }

  private async uninstallHarnessBundle(installed: InstalledPackage): Promise<void> {
    await this.assertHarnessBundleUnmodified(installed);
    const bundle = installed.harnessBundle!;
    const manager = this.harnessProfileManager;
    if (bundle.presetRoot && !manager) throw new Error("This host cannot manage DeepSeek Harness agent presets.");
    if (!manager && !installed.installedPath.startsWith(".offload/")) throw new Error("This host cannot manage DeepSeek Harness profiles.");
    let removed = false;
    let rootRemoved = false;
    try {
      if (!installed.installedPath.startsWith(".offload/")) {
        await manager!.remove(bundle.profile, bundle.name, installed.installedPath);
        removed = true;
      }
      if (bundle.presetRoot && manager) {
        await this.removeHarnessPresetRoot(manager, bundle.profile, installed.installedPath, bundle.presetRoot);
        rootRemoved = true;
      }
      if (installed.type === "mcp") await this.runMcpScript(installed.installedPath, mcpUninstallScript, "uninstall", "deepseek-harness");
      await this.stateStore("global").remove(installed.id, installed.platform, installed.scope, installed.sourceId);
      await this.storage.remove("global", installed.installedPath);
    } catch (error) {
      await this.stateStore("global").upsert(installed).catch(() => undefined);
      if (removed && manager) await manager.add(bundle.profile, bundle.name, installed.installedPath).catch(() => undefined);
      if (rootRemoved && bundle.presetRoot && manager) await this.addHarnessPresetRoot(manager, bundle.profile, installed.installedPath, bundle.presetRoot, true).catch(() => undefined);
      if (installed.type === "mcp") await this.runMcpScript(installed.installedPath, mcpInstallScript, "update", "deepseek-harness").catch(() => undefined);
      throw error;
    }
  }

  private async offloadHarnessBundle(installed: InstalledPackage): Promise<InstalledPackage> {
    await this.assertHarnessBundleUnmodified(installed);
    if (!this.harnessProfileManager) throw new Error("This host cannot manage DeepSeek Harness profiles.");
    const bundle = installed.harnessBundle!;
    const offloadPath = offloadRelativePath("deepseek-harness", installed.type, installed.id);
    if (await this.storage.exists("global", offloadPath)) throw new Error(`Offload path '${offloadPath}' already exists.`);
    let presetRootRemoved = false;
    let bundleRemoved = false;
    try {
      if (bundle.presetRoot) {
        await this.removeHarnessPresetRoot(this.harnessProfileManager, bundle.profile, installed.installedPath, bundle.presetRoot);
        presetRootRemoved = true;
      }
      await this.harnessProfileManager.remove(bundle.profile, bundle.name, installed.installedPath);
      bundleRemoved = true;
      await this.moveDirectory("global", installed.installedPath, offloadPath);
      const moved = { ...installed, installedPath: offloadPath, hotloaded: false, offloadRequestedAt: new Date().toISOString() };
      await this.stateStore("global").upsert(moved);
      return moved;
    } catch (error) {
      if (await this.storage.exists("global", offloadPath)) {
        await this.moveDirectory("global", offloadPath, installed.installedPath).catch(() => undefined);
      }
      if (bundleRemoved) await this.harnessProfileManager.add(bundle.profile, bundle.name, installed.installedPath).catch(() => undefined);
      if (presetRootRemoved && bundle.presetRoot) await this.addHarnessPresetRoot(this.harnessProfileManager, bundle.profile, installed.installedPath, bundle.presetRoot, true).catch(() => undefined);
      throw error;
    }
  }

  private async hotloadHarnessBundle(installed: InstalledPackage): Promise<InstalledPackage> {
    await this.assertHarnessBundleUnmodified(installed);
    if (!this.harnessProfileManager) throw new Error("This host cannot manage DeepSeek Harness profiles.");
    const bundle = installed.harnessBundle!;
    const activePath = installRelativePath("deepseek-harness", installed.type, installed.id, this.config.platformPathOverrides);
    if (await this.storage.exists("global", activePath)) throw new Error(`Active path '${activePath}' already exists.`);
    await this.moveDirectory("global", installed.installedPath, activePath);
    let added = false;
    let presetRootAdded = false;
    try {
      await this.harnessProfileManager.add(bundle.profile, bundle.name, activePath);
      added = true;
      if (bundle.presetRoot) {
        await this.addHarnessPresetRoot(this.harnessProfileManager, bundle.profile, activePath, bundle.presetRoot, true);
        presetRootAdded = true;
      }
      const moved = { ...installed, installedPath: activePath, hotloaded: true, hotloadRequestedAt: new Date().toISOString() };
      await this.stateStore("global").upsert(moved);
      return moved;
    } catch (error) {
      if (added) await this.harnessProfileManager.remove(bundle.profile, bundle.name, activePath).catch(() => undefined);
      if (presetRootAdded && bundle.presetRoot) await this.removeHarnessPresetRoot(this.harnessProfileManager, bundle.profile, activePath, bundle.presetRoot).catch(() => undefined);
      await this.moveDirectory("global", activePath, installed.installedPath).catch(() => undefined);
      throw error;
    }
  }

  private stateStore(scope: InstallScope): InstalledStateStore {
    return new InstalledStateStore(this.storage, scope);
  }

  private async addHarnessPresetRoot(manager: HarnessProfileManager, profile: string, bundlePath: string, presetRoot: string, alreadyOwned: boolean): Promise<void> {
    if (!manager.addPresetRoot) throw new Error("This host cannot manage profile-scoped DeepSeek Harness agent presets.");
    await manager.addPresetRoot(profile, bundlePath, presetRoot, alreadyOwned);
  }

  private async removeHarnessPresetRoot(manager: HarnessProfileManager, profile: string, bundlePath: string, presetRoot: string): Promise<void> {
    if (!manager.removePresetRoot) throw new Error("This host cannot manage profile-scoped DeepSeek Harness agent presets.");
    await manager.removePresetRoot(profile, bundlePath, presetRoot);
  }

  private async installMcp(
    pkg: MarketplacePackage,
    platform: Platform,
    action: "install" | "update" | "revert",
    installedAt = new Date().toISOString(),
    previous?: InstalledPackage,
    persistState = true,
    transform: (installed: InstalledPackage) => InstalledPackage = (installed) => installed
  ): Promise<InstalledPackage> {
    if (platform === "opencode") {
      const owner = previous ?? (await this.listInstalled()).find((item) => item.platform === platform && item.type === "mcp" && item.scope === "global" && item.id === pkg.manifest.id && item.sourceId === pkg.source.id);
      if (owner) this.assertOpenCodeConfigRoot(owner);
    }
    await this.assertNoMcpCollision(pkg, platform, previous);
    const files = await this.fetchFiles(pkg);
    assertMcpPackageScripts(pkg, files);
    this.assertEntrypoints(pkg, files);
    const hostConfig = readMcpHostConfig(pkg, platform, files);
    const installedPath = mcpConfigRelativePath(platform);
    if (platform === "opencode" && await this.storage.exists("global", ".config/opencode/opencode.jsonc")) throw new Error("OpenCode JSONC configuration exists; MCP configuration changes are not supported for JSONC.");
    const existingContent = await this.readOptionalText("global", installedPath);
    const nextContent = platform === "opencode" ? editOpenCodeMcpServer(existingContent, hostConfig.serverName, hostConfig.serverConfig, managedMcpConfig(previous)?.serverConfig)! : platform === "codex"
      ? upsertCodexMcpServer(existingContent, hostConfig.serverName, hostConfig.serverConfig, managedMcpConfig(previous)?.serverConfig)
      : upsertJsonMcpServer(existingContent, hostConfig.serverName, hostConfig.serverConfig, managedMcpConfig(previous)?.serverConfig);
    const preparedPayload = await this.prepareMcpPayload(pkg, platform, files, action, previous?.managedPayloadPath);
    let configWritten = false;
    try {
      await this.writeText("global", installedPath, nextContent);
      configWritten = true;

      const installed = transform({
        id: pkg.manifest.id,
        type: "mcp",
        platform,
        scope: "global",
        version: pkg.manifest.version,
        sourceRepo: sourceRepository(pkg),
        sourceBranch: pkg.source.branch,
        sourcePath: pkg.sourcePath,
        ...sourceMetadata(pkg),
        ...(platform === "opencode" && this.storage.openCodeConfigRoot ? { openCodeConfigRoot: this.storage.openCodeConfigRoot().identity } : {}),
        managedConfig: { kind: "mcp", serverName: hostConfig.serverName, serverConfig: hostConfig.serverConfig },
        managedPayloadPath: preparedPayload.path,
        installedPath,
        installedAt
      });
      if (persistState) await this.stateStore("global").upsert(installed);
      await this.removeLegacyMcpInstallations(pkg.manifest.id, platform, installedPath).catch(() => undefined);
      await this.commitMcpPayload(preparedPayload);
      return installed;
    } catch (error) {
      await this.rollbackMcpPayload(preparedPayload).catch(() => undefined);
      if (configWritten) {
        if (existingContent === undefined) await this.storage.remove("global", installedPath).catch(() => undefined);
        else await this.writeText("global", installedPath, existingContent).catch(() => undefined);
      }
      throw error;
    }
  }

  private async uninstallMcp(installed: InstalledPackage): Promise<void> {
    const configPath = mcpConfigRelativePath(installed.platform);
    if (installed.scope !== "global" || installed.installedPath !== configPath) {
      for (const path of uninstallTargetPaths(installed, this.config)) {
        await this.deleteRelativeDirectory(installed.scope, path);
      }
      await this.stateStore(installed.scope).remove(installed.id, installed.platform, installed.scope, installed.sourceId);
      return;
    }

    if (installed.platform === "opencode" && await this.storage.exists("global", ".config/opencode/opencode.jsonc")) throw new Error("OpenCode JSONC configuration exists; MCP configuration changes are not supported for JSONC.");
    const removeServer = (content: string | undefined) => installed.platform === "opencode" ? editOpenCodeMcpServer(content, installed.id, undefined, managedMcpConfig(installed)?.serverConfig) : installed.platform === "codex"
      ? removeCodexMcpServer(content, installed.id)
      : removeJsonMcpServer(content, installed.id, managedMcpConfig(installed)?.serverConfig);
    removeServer(await this.readOptionalText("global", configPath));
    if (installed.managedPayloadPath) {
      if (!installed.sourceId || installed.managedPayloadPath !== mcpPayloadRelativePath(installed.platform, installed.sourceId, installed.id)) {
        throw new Error(`MCP package '${installed.id}' has an unexpected managed payload path and will not execute it.`);
      }
      await this.runMcpScript(installed.managedPayloadPath, mcpUninstallScript, "uninstall", installed.platform);
    }

    if (installed.platform === "opencode" && await this.storage.exists("global", ".config/opencode/opencode.jsonc")) throw new Error("OpenCode JSONC configuration exists; MCP configuration changes are not supported for JSONC.");
    const existingContent = await this.readOptionalText("global", configPath);
    const nextContent = removeServer(existingContent);
    if (nextContent !== undefined && nextContent !== existingContent) {
      await this.writeText("global", configPath, nextContent);
    }
    await this.stateStore("global").remove(installed.id, installed.platform, "global", installed.sourceId);
    if (installed.managedPayloadPath) await this.storage.remove("global", installed.managedPayloadPath);
  }

  private async prepareMcpPayload(
    pkg: MarketplacePackage,
    platform: Platform,
    files: readonly PackageFile[],
    action: Exclude<McpScriptAction, "uninstall">,
    existingOwnerPath?: string
  ): Promise<PreparedMcpPayload> {
    const path = mcpPayloadRelativePath(platform, pkg.source.id, pkg.manifest.id);
    const backupPath = `${path}.backup-${randomUUID()}`;
    const hadPrevious = await this.storage.exists("global", path);
    if (hadPrevious && existingOwnerPath !== path) {
      throw new Error(`Managed MCP payload path '${path}' already exists without matching installed ownership.`);
    }
    if (hadPrevious) await this.storage.move("global", path, backupPath);
    try {
      await this.replaceDirectory("global", path, files);
      await this.runMcpScript(path, mcpInstallScript, action, platform);
      return { path, ...(hadPrevious ? { backupPath } : {}) };
    } catch (error) {
      await this.storage.remove("global", path).catch(() => undefined);
      if (hadPrevious && await this.storage.exists("global", backupPath)) {
        await this.storage.move("global", backupPath, path).catch(() => undefined);
      }
      throw error;
    }
  }

  private async commitMcpPayload(prepared: PreparedMcpPayload): Promise<void> {
    if (prepared.backupPath) await this.storage.remove("global", prepared.backupPath).catch(() => undefined);
  }

  private async rollbackMcpPayload(prepared: PreparedMcpPayload): Promise<void> {
    await this.storage.remove("global", prepared.path);
    if (prepared.backupPath && await this.storage.exists("global", prepared.backupPath)) {
      await this.storage.move("global", prepared.backupPath, prepared.path);
    }
  }

  private async runMcpScript(
    packagePath: string,
    script: "install.py" | "uninstall.py",
    action: McpScriptAction,
    platform: Platform
  ): Promise<void> {
    if (!this.mcpScriptRunner) throw new Error("This host cannot execute MCP package lifecycle scripts.");
    await this.mcpScriptRunner.run({ scope: "global", packagePath, script, action, platform, timeoutMs: mcpScriptTimeoutMs });
  }

  private async removeLegacyMcpInstallations(id: string, platform: Platform, configPath: string): Promise<void> {
    for (const scope of ["workspace", "global"] as const) {
      const stateStore = this.stateStore(scope);
      const legacy = (await stateStore.read()).packages.filter((item) =>
        item.id === id
        && item.type === "mcp"
        && item.platform === platform
        && item.installedPath !== configPath
      );
      for (const installed of legacy) {
        for (const path of uninstallTargetPaths(installed, this.config)) {
          await this.deleteRelativeDirectory(scope, path);
        }
        await stateStore.removeInstalled(installed);
      }
    }
  }

  private async installClaudeHook(
    pkg: MarketplacePackage,
    scope: InstallScope,
    installedAt = new Date().toISOString(),
    previous?: InstalledPackage,
    persistState = true
  ): Promise<InstalledPackage> {
    const files = await this.fetchFiles(pkg);
    this.assertEntrypoints(pkg, files);
    const entrypoint = files.find((file) => file.relativePath === (pkg.manifest.platformEntrypoints?.claude ?? pkg.manifest.entrypoint));
    if (!entrypoint) {
      throw new Error(`Claude hook '${pkg.manifest.id}' is missing entrypoint '${pkg.manifest.entrypoint}'.`);
    }
    const contribution = readClaudeHookConfig(Buffer.from(entrypoint.content).toString("utf8"), pkg.manifest.entrypoint);
    const installPath = installRelativePath("claude", "hook", pkg.manifest.id, this.config.platformPathOverrides);
    await this.assertNoInstallCollision(pkg, "claude", scope, installPath);
    await this.replacePackage(scope, installPath, files, pkg, "claude");
    const settingsPath = ".claude/settings.json";
    const settings = await this.readOptionalText(scope, settingsPath);
    if (previous?.managedConfig?.kind === "hook") {
      const withoutPrevious = removeClaudeHookConfig(settings, previous.managedConfig.hooks);
      await this.writeText(scope, settingsPath, upsertClaudeHookConfig(withoutPrevious, contribution));
    } else {
      await this.writeText(scope, settingsPath, upsertClaudeHookConfig(settings, contribution));
    }
    const installed: InstalledPackage = {
      id: pkg.manifest.id,
      type: "hook",
      platform: "claude",
      scope,
      version: pkg.manifest.version,
      sourceRepo: sourceRepository(pkg),
      sourceBranch: pkg.source.branch,
      sourcePath: pkg.sourcePath,
      ...sourceMetadata(pkg),
      managedConfig: { kind: "hook", hooks: contribution },
      installedPath: installPath,
      installedAt
    };
    if (persistState) {
      await this.stateStore(scope).upsert(installed);
    }
    return installed;
  }

  private async updateOffloadedClaudeHook(pkg: MarketplacePackage, installed: InstalledPackage): Promise<InstalledPackage> {
    const files = await this.fetchFiles(pkg);
    this.assertEntrypoints(pkg, files);
    const entrypoint = files.find((file) => file.relativePath === (pkg.manifest.platformEntrypoints?.claude ?? pkg.manifest.entrypoint));
    if (!entrypoint) {
      throw new Error(`Claude hook '${pkg.manifest.id}' is missing entrypoint '${pkg.manifest.entrypoint}'.`);
    }
    const contribution = readClaudeHookConfig(Buffer.from(entrypoint.content).toString("utf8"), pkg.manifest.entrypoint);
    await this.replacePackage(installed.scope, installed.installedPath, files, pkg, "claude");
    return {
      ...installed,
      version: pkg.manifest.version,
      sourceRepo: sourceRepository(pkg),
      sourceBranch: pkg.source.branch,
      sourcePath: pkg.sourcePath,
      ...sourceMetadata(pkg),
      managedConfig: { kind: "hook", hooks: contribution }
    };
  }

  private async uninstallClaudeHook(installed: InstalledPackage): Promise<void> {
    await this.removeClaudeHookContribution(installed);
    for (const target of uninstallTargetPaths(installed, this.config)) {
      await this.deleteRelativeDirectory(installed.scope, target);
    }
    await this.stateStore(installed.scope).remove(installed.id, installed.platform, installed.scope, installed.sourceId);
  }

  private async removeClaudeHookContribution(installed: InstalledPackage): Promise<void> {
    if (installed.managedConfig?.kind !== "hook") {
      throw new Error(`Claude hook '${installed.id}' has no tracked settings contribution and will not be removed.`);
    }
    const settingsPath = ".claude/settings.json";
    const existing = await this.readOptionalText(installed.scope, settingsPath);
    const next = removeClaudeHookConfig(existing, installed.managedConfig.hooks);
    if (next !== undefined && next !== existing) {
      await this.writeText(installed.scope, settingsPath, next);
    }
  }

  private async restoreClaudeHookContribution(installed: InstalledPackage): Promise<void> {
    if (installed.managedConfig?.kind !== "hook") {
      throw new Error(`Claude hook '${installed.id}' has no tracked settings contribution and cannot be hotloaded.`);
    }
    const settingsPath = ".claude/settings.json";
    const existing = await this.readOptionalText(installed.scope, settingsPath);
    await this.writeText(installed.scope, settingsPath, upsertClaudeHookConfig(existing, installed.managedConfig.hooks));
  }

  private async replacePackage(
    scope: InstallScope,
    installPath: string,
    files: readonly PackageFile[],
    pkg: MarketplacePackage,
    platform: Platform
  ): Promise<void> {
    const payloadFiles = files.filter((file) => !isRootManifestFile(file.relativePath));
    const codexAgent = codexAgentContribution(pkg, platform, files, this.config);
    if (codexAgent) {
      const entrypoint = payloadFiles.find((file) => file.relativePath === (pkg.manifest.platformEntrypoints?.[platform] ?? pkg.manifest.entrypoint))!;
      await this.replaceDirectory(scope, installPath, payloadFiles);
      const activePath = installRelativePath(platform, pkg.manifest.type, pkg.manifest.id, this.config.platformPathOverrides);
      if (installPath === activePath) await this.storage.writeFileAtomic(scope, codexAgent.configPath, entrypoint.content);
      return;
    }
    if (platform !== "claude" || !isClaudeFlatFilePackage(pkg)) {
      await this.replaceDirectory(scope, installPath, payloadFiles);
      return;
    }
    const entrypoint = payloadFiles.find((file) => file.relativePath === (pkg.manifest.platformEntrypoints?.[platform] ?? pkg.manifest.entrypoint));
    if (!entrypoint) {
      throw new Error(`Claude package '${pkg.manifest.id}' is missing entrypoint '${pkg.manifest.entrypoint}'.`);
    }
    const entrypoints = new Set([pkg.manifest.entrypoint, ...Object.values(pkg.manifest.platformEntrypoints ?? {})]);
    if (payloadFiles.some((file) => !entrypoints.has(file.relativePath))) {
      throw new Error(`Claude ${pkg.manifest.type} package '${pkg.manifest.id}' must contain only its Markdown entrypoint.`);
    }
    await this.deleteRelativeDirectory(scope, installPath);
    await this.storage.writeFile(scope, installPath, entrypoint.content);
  }

  private assertEntrypoints(pkg: MarketplacePackage, files: readonly PackageFile[]): void {
    for (const path of [pkg.manifest.entrypoint, ...Object.values(pkg.manifest.platformEntrypoints ?? {})]) {
      if (!files.some((file) => file.relativePath === path)) throw new Error(`Package '${pkg.manifest.id}' is missing entrypoint '${path}'.`);
    }
  }

  private assertOpenCodeConfigRoot(installed: InstalledPackage): void {
    if (installed.platform !== "opencode" || installed.scope !== "global") return;
    const root = this.storage.openCodeConfigRoot?.();
    if (!root) {
      if (installed.openCodeConfigRoot) throw new Error("This host cannot verify the OpenCode configuration root.");
      return;
    }
    if (installed.openCodeConfigRoot ? installed.openCodeConfigRoot !== root.identity : !root.isDefault) throw new Error("OpenCode configuration directory changed since installation. Restore the original environment before modifying this package.");
  }

  /** Restore the owned payload, discovery file, and state if an agent operation fails. */
  private async withOpenCodeAgentRollback<T>(scope: InstallScope, id: string, action: () => Promise<T>): Promise<T> {
    if (scope === "cloud" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id)) throw new Error("Invalid OpenCode agent installation identity.");
    if (!this.storage.listFiles) throw new Error("This host cannot safely snapshot OpenCode agent files.");
    await this.recoverOpenCodeAgent(scope, false);
    const active = installRelativePath("opencode", "agent", id, this.config.platformPathOverrides, scope);
    const offloaded = offloadRelativePath("opencode", "agent", id);
    const configPath = safeJoinRelative(scope === "global" ? ".config/opencode/agents" : ".opencode/agents", `${id}.md`);
    const owners = (await this.stateStore(scope).read()).packages.filter((item) => item.platform === "opencode" && item.type === "agent" && item.scope === scope && item.id === id);
    for (const owner of owners) {
      if (owner.installedPath !== active && owner.installedPath !== offloaded) throw new Error("OpenCode package has an unexpected managed path.");
      this.assertOpenCodeConfigRoot(owner);
      await this.assertOpenCodeAgentUnmodified(owner);
    }
    for (const target of [active, offloaded]) {
      if (await this.storage.exists(scope, target) && !owners.some((owner) => owner.installedPath === target)) throw new Error(`OpenCode package path '${target}' exists without matching marketplace ownership.`);
    }
    if (await this.storage.exists(scope, configPath) && !owners.some((owner) => owner.managedConfig?.kind === "opencode-agent" && owner.managedConfig.configPath === configPath)) throw new Error(`OpenCode agent '${configPath}' exists without matching marketplace ownership.`);
    const directories = await Promise.all([active, offloaded].map(async (path) => ({ path, files: await this.snapshotDirectory(scope, path) })));
    const files = await Promise.all([configPath, stateRelativePath()].map(async (path) => ({ path, content: await this.storage.readFile(scope, path) })));
    const transactionId = randomUUID();
    const journal = { version: 1, transactionId, ownerPid: process.pid, id, scope, active, rootIdentity: scope === "global" ? this.storage.openCodeConfigRoot?.().identity ?? null : null, directories: directories.map((item) => ({ path: item.path, files: item.files?.map((file) => ({ path: file.relativePath, content: Buffer.from(file.content).toString("base64"), sha256: sha256(file.content) })) ?? null })), files: files.map((item) => ({ path: item.path, content: item.content === undefined ? null : Buffer.from(item.content).toString("base64"), sha256: item.content === undefined ? null : sha256(item.content) })) };
    const encodedJournal = Buffer.from(JSON.stringify(journal), "utf8");
    if (encodedJournal.byteLength > maxOpenCodeJournalBytes) throw new Error("OpenCode agent snapshot is too large for safe recovery.");
    activeOpenCodeTransactions.add(transactionId);
    try { await this.storage.writeFileAtomic(scope, openCodeJournalPath, encodedJournal); }
    catch (error) { activeOpenCodeTransactions.delete(transactionId); throw error; }
    let completed = false;
    let result: T;
    try {
      result = await openCodeTransactionContext.run(transactionId, action);
      completed = true;
      await this.storage.remove(scope, openCodeJournalPath);
      return result;
    } catch (error) {
      if (completed && !await this.storage.exists(scope, openCodeJournalPath)) return result!;
      try { await this.restoreOpenCodeSnapshots(scope, directories, files); await this.storage.remove(scope, openCodeJournalPath); }
      catch (failure) { throw new AggregateError([error, failure], "OpenCode agent operation failed and rollback was incomplete; recovery will retry.", { cause: error }); }
      throw error;
    } finally {
      activeOpenCodeTransactions.delete(transactionId);
    }
  }

  private async restoreOpenCodeSnapshots(scope: InstallScope, directories: readonly { readonly path: string; readonly files: readonly PackageFile[] | undefined }[], files: readonly { readonly path: string; readonly content: Uint8Array | undefined }[]): Promise<void> {
    for (const snapshot of directories) {
      const current = await this.snapshotDirectory(scope, snapshot.path);
      if (!samePackageFiles(current, snapshot.files)) {
        if (snapshot.files === undefined) await this.storage.remove(scope, snapshot.path);
        else await this.storage.replaceDirectory(scope, snapshot.path, snapshot.files);
      }
    }
    for (const snapshot of files) {
      const current = await this.storage.readFile(scope, snapshot.path);
      if (!sameOptionalBytes(current, snapshot.content)) {
        if (snapshot.content === undefined) await this.storage.remove(scope, snapshot.path);
        else await this.storage.writeFileAtomic(scope, snapshot.path, snapshot.content);
      }
    }
  }

  private async recoverOpenCodeAgent(scope: InstallScope, allowActive = true, locked = false): Promise<void> {
    if (scope === "cloud") return;
    const content = await this.storage.readFile(scope, openCodeJournalPath);
    if (!content) return;
    if (content.byteLength > maxOpenCodeJournalBytes) throw new Error("OpenCode agent recovery journal exceeds the safe size limit.");
    const value: unknown = JSON.parse(Buffer.from(content).toString("utf8"));
    if (!isRecord(value) || value.version !== 1 || typeof value.transactionId !== "string" || !/^[0-9a-f-]{36}$/.test(value.transactionId) || typeof value.ownerPid !== "number" || !Number.isSafeInteger(value.ownerPid) || value.ownerPid <= 0 || value.scope !== scope || typeof value.id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value.id)) throw new Error("Invalid OpenCode agent recovery journal.");
    if (activeOpenCodeTransactions.has(value.transactionId)) {
      if (!allowActive) throw new Error("An OpenCode agent operation is already running.");
      if (openCodeTransactionContext.getStore() === value.transactionId) return;
      if (!locked && this.storage.withRecoveryLock) return this.storage.withRecoveryLock(scope, () => this.recoverOpenCodeAgent(scope, allowActive, true));
      throw new Error("An OpenCode agent operation is already running.");
    }
    if (!locked && this.storage.withRecoveryLock) return this.storage.withRecoveryLock(scope, () => this.recoverOpenCodeAgent(scope, allowActive, true));
    if (value.ownerPid !== process.pid && isProcessAlive(value.ownerPid)) throw new Error("An OpenCode agent operation is still running; recovery cannot start.");
    if (value.rootIdentity !== (scope === "global" ? this.storage.openCodeConfigRoot?.().identity ?? null : null)) throw new Error("OpenCode configuration directory changed during an interrupted operation; restore the original environment to recover it.");
    const active = installRelativePath("opencode", "agent", value.id, this.config.platformPathOverrides, scope);
    const expectedDirectories = [active, offloadRelativePath("opencode", "agent", value.id)];
    const expectedFiles = [safeJoinRelative(scope === "global" ? ".config/opencode/agents" : ".opencode/agents", `${value.id}.md`), stateRelativePath()];
    if (value.active !== active || !Array.isArray(value.directories) || value.directories.length !== 2 || !Array.isArray(value.files) || value.files.length !== 2) throw new Error("Invalid OpenCode agent recovery journal paths.");
    const directories = value.directories.map((item: unknown, index: number) => {
      if (!isRecord(item) || item.path !== expectedDirectories[index] || (item.files !== null && !Array.isArray(item.files))) throw new Error("Invalid OpenCode agent recovery directory.");
      const files = item.files === null ? undefined : (item.files as unknown[]).map((file): PackageFile => {
        if (!isRecord(file) || typeof file.path !== "string" || safeJoinRelative(file.path) !== file.path) throw new Error("Unsafe OpenCode agent recovery file.");
        return { relativePath: file.path, content: decodeJournalBytes(file.content, file.sha256) };
      });
      if (files && new Set(files.map((file) => file.relativePath)).size !== files.length) throw new Error("Duplicate OpenCode agent recovery file.");
      return { path: expectedDirectories[index], files };
    });
    const files = value.files.map((item: unknown, index: number) => {
      if (!isRecord(item) || item.path !== expectedFiles[index]) throw new Error("Invalid OpenCode agent recovery file path.");
      return { path: expectedFiles[index], content: item.content === null && item.sha256 === null ? undefined : decodeJournalBytes(item.content, item.sha256) };
    });
    await this.restoreOpenCodeSnapshots(scope, directories, files);
    await this.storage.remove(scope, openCodeJournalPath);
  }

  private async snapshotDirectory(scope: InstallScope, path: string): Promise<readonly PackageFile[] | undefined> {
    if (!await this.storage.exists(scope, path)) return undefined;
    if (!this.storage.listFiles) throw new Error("This host cannot safely snapshot OpenCode agent files.");
    const names = await this.storage.listFiles(scope, path);
    return Promise.all([...names].sort().map(async (name) => {
      const content = await this.storage.readFile(scope, safeJoinRelative(path, name));
      if (content === undefined) throw new Error(`OpenCode agent file '${name}' disappeared while taking a snapshot.`);
      return { relativePath: safeJoinRelative(name), content };
    }));
  }

  private async openCodeAgentContribution(pkg: MarketplacePackage, scope: InstallScope, activePath: string, files: readonly PackageFile[]): Promise<Extract<ManagedConfigContribution, { kind: "opencode-agent" }>> {
    const entrypoint = pkg.manifest.platformEntrypoints?.opencode ?? pkg.manifest.entrypoint;
    if (!entrypoint.endsWith(".md")) throw new Error("OpenCode agent entrypoint must be Markdown.");
    const file = files.find((item) => item.relativePath === entrypoint);
    if (!file || !this.storage.resolveLocalPath) throw new Error("OpenCode agent requires its entrypoint and a local filesystem path.");
    const root = await this.storage.resolveLocalPath(scope, activePath);
    const content = Buffer.from(Buffer.from(file.content).toString("utf8").replaceAll("{{packageRoot}}", root.replaceAll("\\", "/")), "utf8");
    const configPath = safeJoinRelative(scope === "global" ? ".config/opencode/agents" : ".opencode/agents", `${pkg.manifest.id}.md`);
    return { kind: "opencode-agent", configPath, entrypoint, contentSha256: sha256(content) };
  }

  private async assertOpenCodeAgentAvailable(pkg: MarketplacePackage, scope: InstallScope, contribution: Extract<ManagedConfigContribution, { kind: "opencode-agent" }>, knownOwner?: InstalledPackage): Promise<void> {
    if (!await this.storage.exists(scope, contribution.configPath)) return;
    if (knownOwner && isOffloaded(knownOwner)) throw new Error(`OpenCode agent '${contribution.configPath}' already exists while the package is offloaded.`);
    const owner = knownOwner ?? (await this.listInstalled()).find((item) => item.platform === "opencode" && item.scope === scope && item.sourceId === pkg.source.id && (item.qualifiedName ?? item.id) === pkg.manifest.qualifiedName);
    if (owner?.managedConfig?.kind !== "opencode-agent" || owner.managedConfig.configPath !== contribution.configPath) throw new Error(`OpenCode agent '${contribution.configPath}' already exists without matching ownership.`);
    await this.assertOpenCodeAgentUnmodified(owner);
  }

  private async assertOpenCodeAgentUnmodified(installed: InstalledPackage): Promise<void> {
    const managed = installed.managedConfig;
    if (managed?.kind !== "opencode-agent") return;
    const expected = safeJoinRelative(installed.scope === "global" ? ".config/opencode/agents" : ".opencode/agents", `${installed.id}.md`);
    if (installed.platform !== "opencode" || installed.type !== "agent" || managed.configPath !== expected) throw new Error("Invalid OpenCode agent ownership metadata.");
    const content = await this.storage.readFile(installed.scope, expected);
    if (content && isOffloaded(installed)) throw new Error(`OpenCode agent '${expected}' exists while the package is offloaded.`);
    if (content && sha256(content) !== managed.contentSha256) throw new Error(`OpenCode agent '${expected}' was modified outside AI Marketplace.`);
  }

  private async writeOpenCodeAgent(scope: InstallScope, activePath: string, managed: Extract<ManagedConfigContribution, { kind: "opencode-agent" }>): Promise<void> {
    if (!this.storage.resolveLocalPath) throw new Error("OpenCode agents require a local filesystem path.");
    const file = await this.storage.readFile(scope, safeJoinRelative(activePath, managed.entrypoint));
    if (!file) throw new Error("OpenCode agent entrypoint is missing.");
    const root = await this.storage.resolveLocalPath(scope, activePath);
    const content = Buffer.from(Buffer.from(file).toString("utf8").replaceAll("{{packageRoot}}", root.replaceAll("\\", "/")), "utf8");
    if (sha256(content) !== managed.contentSha256) throw new Error("OpenCode agent entrypoint does not match its ownership metadata.");
    await this.storage.writeFileAtomic(scope, managed.configPath, content);
  }

  private async assertCodexAgentConfigAvailable(
    pkg: MarketplacePackage,
    scope: InstallScope,
    installPath: string,
    contribution: ManagedConfigContribution | undefined,
    knownOwner?: InstalledPackage
  ): Promise<void> {
    if (contribution?.kind !== "codex-agent" || !await this.storage.exists(scope, contribution.configPath)) return;
    const owner = knownOwner ?? (await this.listInstalled()).find((item) =>
      item.type === "agent"
      && item.platform === "codex"
      && item.scope === scope
      && item.installedPath === installPath
      && item.sourceId === pkg.source.id
      && (item.qualifiedName ?? item.id) === pkg.manifest.qualifiedName
    );
    if (owner?.managedConfig?.kind !== "codex-agent") {
      throw new Error(`Codex agent config '${contribution.configPath}' already exists without matching installed ownership.`);
    }
    await this.assertManagedCodexAgentConfigUnmodified(owner);
  }

  private async assertManagedCodexAgentConfigUnmodified(installed: InstalledPackage): Promise<void> {
    const managed = installed.managedConfig;
    if (managed?.kind !== "codex-agent") return;
    const expectedPath = codexAgentConfigRelativePath(installed.id, this.config.platformPathOverrides);
    if (installed.platform !== "codex" || installed.type !== "agent" || managed.configPath !== expectedPath
      || !/^[0-9a-f]{64}$/.test(managed.contentSha256)) {
      throw new Error(`Codex agent '${installed.id}' has invalid managed config ownership metadata.`);
    }
    const content = await this.storage.readFile(installed.scope, managed.configPath);
    if (content === undefined) return;
    if (sha256(content) !== managed.contentSha256) {
      throw new Error(`Codex agent config '${managed.configPath}' was modified after installation; refusing to overwrite or remove it.`);
    }
  }

  private async materializeCodexAgentConfig(
    scope: InstallScope,
    activePath: string,
    packageId: string,
    managed: Extract<ManagedConfigContribution, { readonly kind: "codex-agent" }>
  ): Promise<void> {
    const content = await this.storage.readFile(scope, safeJoinRelative(activePath, `${packageId}.toml`));
    if (content === undefined || sha256(content) !== managed.contentSha256) {
      throw new Error(`Codex agent '${packageId}' managed payload does not match its recorded TOML config.`);
    }
    await this.storage.writeFileAtomic(scope, managed.configPath, content);
  }

  private async assertNoInstallCollision(
    pkg: MarketplacePackage,
    platform: Platform,
    scope: InstallScope,
    installPath: string
  ): Promise<void> {
    const installed = await this.listInstalled();
    if (platform === "opencode" && scope === "global") {
      for (const item of installed.filter((entry) => entry.platform === platform && entry.scope === scope && entry.id === pkg.manifest.id && entry.sourceId === pkg.source.id)) this.assertOpenCodeConfigRoot(item);
    }
    if (platform === "opencode" && installed.some((item) => item.platform === platform && item.scope === scope && item.sourceId === pkg.source.id && (item.qualifiedName ?? item.id) === pkg.manifest.qualifiedName && isOffloaded(item))) throw new Error("OpenCode package is offloaded; hotload it before installing again.");
    const collision = installed.find((item) =>
      item.platform === platform
      && item.scope === scope
      && item.installedPath === installPath
      && (item.sourceId !== pkg.source.id || (item.qualifiedName ?? item.id) !== pkg.manifest.qualifiedName)
    );
    if (collision) {
      throw new Error(`Install path '${installPath}' is already managed by '${collision.qualifiedName ?? collision.id}' from another source.`);
    }
    if (platform === "opencode" && await this.storage.exists(scope, installPath) && !installed.some((item) => item.platform === platform && item.scope === scope && item.installedPath === installPath && item.sourceId === pkg.source.id && (item.qualifiedName ?? item.id) === pkg.manifest.qualifiedName)) {
      throw new Error(`OpenCode package path '${installPath}' exists without matching marketplace ownership.`);
    }
  }

  private async assertMigrationDestinationAvailable(pkg: MarketplacePackage, predecessor: InstalledPackage, destination: string): Promise<void> {
    const state = await this.stateStore(predecessor.scope).read();
    const collision = state.packages.find((item) => item.platform === predecessor.platform && item.scope === predecessor.scope
      && item.sourceId === pkg.source.id && item.qualifiedName === pkg.manifest.qualifiedName);
    if (collision) throw new Error(`Destination package '${pkg.manifest.qualifiedName}' is already installed.`);
    const pathOwner = state.packages.find((item) => item.platform === predecessor.platform && item.installedPath === destination
      && !(item.id === predecessor.id && item.sourceId === predecessor.sourceId && item.qualifiedName === predecessor.qualifiedName
        && item.sourceRepo === predecessor.sourceRepo && item.sourceBranch === predecessor.sourceBranch && item.sourcePath === predecessor.sourcePath));
    if (pathOwner) throw new Error(`Managed destination '${destination}' is already owned by '${pathOwner.sourceId ?? "legacy"}:${pathOwner.qualifiedName ?? pathOwner.id}'.`);
    if (destination !== predecessor.installedPath && !pathOwner && await this.storage.exists(predecessor.scope, destination)) {
      throw new Error(`Managed destination '${destination}' already exists without marketplace ownership.`);
    }
  }

  private migratedRecord(pkg: MarketplacePackage, predecessor: InstalledPackage, installedPath: string, migratedAt: string, files: readonly PackageFile[]): InstalledPackage {
    const { revertedAt: _revertedAt, revertedFromVersion: _revertedFromVersion, managedConfig: _managedConfig, managedPayloadPath: _managedPayloadPath, sourceRevision: _sourceRevision, ...preserved } = predecessor;
    const managedConfig = pkg.manifest.type === "mcp"
      ? (() => { const config = readMcpHostConfig(pkg, predecessor.platform, files); return { kind: "mcp" as const, serverName: config.serverName, serverConfig: config.serverConfig }; })()
      : pkg.manifest.type === "hook" && predecessor.platform === "claude"
        ? (() => { const entrypoint = files.find((file) => file.relativePath === pkg.manifest.entrypoint); if (!entrypoint) throw new Error(`Claude hook '${pkg.manifest.id}' is missing entrypoint '${pkg.manifest.entrypoint}'.`); return { kind: "hook" as const, hooks: readClaudeHookConfig(Buffer.from(entrypoint.content).toString("utf8"), pkg.manifest.entrypoint) }; })()
        : undefined;
    return {
      ...preserved,
      id: pkg.manifest.id,
      version: pkg.manifest.version,
      sourceRepo: sourceRepository(pkg),
      sourceBranch: pkg.source.branch,
      sourcePath: pkg.sourcePath,
      ...(pkg.sourceRevision ? { sourceRevision: pkg.sourceRevision } : {}),
      ...sourceMetadata(pkg),
      installedPath,
      ...(pkg.manifest.type === "mcp" ? { managedPayloadPath: mcpPayloadRelativePath(predecessor.platform, pkg.source.id, pkg.manifest.id) } : {}),
      ...(managedConfig === undefined ? {} : { managedConfig }),
      migrationHistory: [...(predecessor.migrationHistory ?? []), { migratedAt, from: migrationSnapshot(predecessor), to: migrationSnapshotForPackage(pkg) }]
    };
  }

  private migratedMcpConfig(pkg: MarketplacePackage, predecessor: InstalledPackage, files: readonly PackageFile[], existing: string | undefined): string {
    const previous = managedMcpConfig(predecessor);
    if (!previous) throw new Error(`MCP package '${predecessor.id}' has no tracked configuration contribution and cannot be migrated safely.`);
    const next = readMcpHostConfig(pkg, predecessor.platform, files);
    const removed = predecessor.platform === "codex"
      ? removeCodexMcpServer(existing, previous.serverName, previous.serverConfig)
      : removeJsonMcpServer(existing, previous.serverName, previous.serverConfig);
    return predecessor.platform === "codex"
      ? upsertCodexMcpServer(removed, next.serverName, next.serverConfig)
      : upsertJsonMcpServer(removed, next.serverName, next.serverConfig);
  }

  private migratedClaudeHookConfig(pkg: MarketplacePackage, predecessor: InstalledPackage, files: readonly PackageFile[], existing: string | undefined): string {
    const entrypoint = files.find((file) => file.relativePath === pkg.manifest.entrypoint);
    if (!entrypoint) throw new Error(`Claude hook '${pkg.manifest.id}' is missing entrypoint '${pkg.manifest.entrypoint}'.`);
    const previous = predecessor.managedConfig?.kind === "hook" ? predecessor.managedConfig : undefined;
    if (!previous) throw new Error(`Claude hook '${predecessor.id}' has no tracked settings contribution and cannot be migrated safely.`);
    const removed = removeClaudeHookConfig(existing, previous.hooks);
    return upsertClaudeHookConfig(removed, readClaudeHookConfig(Buffer.from(entrypoint.content).toString("utf8"), pkg.manifest.entrypoint));
  }

  private async rollbackMigration(journal: MigrationJournal): Promise<void> {
    const scope = journal.previous.scope;
    const state = await this.stateStore(scope).read();
    const committed = state.packages.some((item) => item.id === journal.next.id && item.platform === journal.next.platform && item.scope === journal.next.scope && item.sourceId === journal.next.sourceId);
    if (committed) {
      await this.storage.remove(scope, `.ai_marketplace/migrations/${journal.operationId}`);
      await this.storage.remove(scope, migrationJournalPath());
      return;
    }
    if (journal.targetPath !== journal.previous.installedPath) await this.storage.remove(scope, journal.targetPath);
    if (journal.payloadBackup && await this.storage.exists(scope, journal.payloadBackup)) {
      await this.storage.remove(scope, journal.previous.installedPath);
      await this.storage.move(scope, journal.payloadBackup, journal.previous.installedPath);
    }
    if (journal.configPath && journal.configBackup && await this.storage.exists(scope, journal.configBackup)) {
      await this.storage.remove(scope, journal.configPath);
      await this.storage.move(scope, journal.configBackup, journal.configPath);
    }
    await this.storage.remove(scope, `.ai_marketplace/migrations/${journal.operationId}`);
    await this.storage.remove(scope, migrationJournalPath());
  }

  private async recoverMigration(scope: InstallScope): Promise<void> {
    const content = await this.readOptionalText(scope, migrationJournalPath());
    if (!content) return;
    const parsed = this.validateMigrationJournal(JSON.parse(content) as unknown, scope);
    await this.rollbackMigration(parsed);
  }

  private validateMigrationJournal(value: unknown, scope: InstallScope): MigrationJournal {
    if (!isRecord(value) || typeof value.operationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(value.operationId)
      || !isRecord(value.previous) || !isRecord(value.next) || typeof value.targetPath !== "string") {
      throw new Error("Migration recovery journal is malformed.");
    }
    const previous = value.previous as unknown as MigrationJournal["previous"];
    const next = value.next as unknown as MigrationJournal["next"];
    if (!isMigrationJournalPrevious(previous) || !isMigrationJournalNext(next)
      || previous.scope !== scope || next.scope !== scope || previous.platform !== next.platform) {
      throw new Error("Migration recovery journal has incompatible identities or scope.");
    }
    if (!isCanonicalInstalledPath(previous as InstalledPackage, this.config)) throw new Error("Migration recovery journal contains an unexpected predecessor path.");
    const expectedTarget = previous.type === "mcp" ? previous.installedPath
      : previous.scope === "cloud" ? cloudInstallPath(previous.platform, previous.type, next.id)
        : previous.installedPath.startsWith(".offload/") ? offloadRelativePath(previous.platform, previous.type, next.id)
          : installRelativePath(previous.platform, previous.type, next.id, this.config.platformPathOverrides);
    const backupRoot = `.ai_marketplace/migrations/${value.operationId}`;
    const expectedPayloadBackup = previous.scope === "cloud" || previous.type === "mcp" ? undefined : `${backupRoot}/payload`;
    const expectedConfigPath = migrationConfigPath(previous as InstalledPackage);
    const expectedConfigBackup = expectedConfigPath ? `${backupRoot}/config` : undefined;
    if (value.targetPath !== expectedTarget || value.payloadBackup !== expectedPayloadBackup
      || value.configPath !== expectedConfigPath || value.configBackup !== expectedConfigBackup) {
      throw new Error("Migration recovery journal contains unexpected managed paths.");
    }
    return value as unknown as MigrationJournal;
  }

  private assertCompatibleRollback(pkg: MarketplacePackage, installed: InstalledPackage): void {
    if (sourceRepository(pkg) !== installed.sourceRepo
      || pkg.source.branch !== installed.sourceBranch
      || (installed.sourceId !== undefined && pkg.source.id !== installed.sourceId)
      || pkg.sourcePath !== installed.sourcePath
      || pkg.manifest.id !== installed.id
      || pkg.manifest.qualifiedName !== (installed.qualifiedName ?? installed.id)
      || pkg.manifest.type !== installed.type
      || !pkg.manifest.platforms.includes(installed.platform)
      || !pkg.manifest.delivery.includes(installed.scope)
      || !isCanonicalInstalledPath(installed, this.config)) {
      throw new Error("Rollback snapshot is not compatible with the installed package source, identity, platform, or scope.");
    }
  }

  private async assertNoMcpCollision(pkg: MarketplacePackage, platform: Platform, previous?: InstalledPackage): Promise<void> {
    const collision = (await this.listInstalled()).find((item) =>
      item.type === "mcp"
      && item.platform === platform
      && item.id === pkg.manifest.id
      && (item.sourceId !== undefined || item.installedPath === mcpConfigRelativePath(platform))
      && !sameInstalledRecord(item, previous)
      && (item.sourceId !== pkg.source.id || (item.qualifiedName ?? item.id) !== pkg.manifest.qualifiedName)
    );
    if (collision) {
      throw new Error(`MCP server '${pkg.manifest.id}' is already managed by another package source.`);
    }
  }

  private async replaceDirectory(scope: InstallScope, relativeDirectory: string, files: readonly PackageFile[]): Promise<void> {
    await this.storage.replaceDirectory(scope, relativeDirectory, files.map((file) => ({
      relativePath: safeJoinRelative(file.relativePath),
      content: file.content
    })));
  }

  private async moveDirectory(scope: InstallScope, fromRelativePath: string, toRelativePath: string): Promise<void> {
    await this.storage.move(scope, fromRelativePath, toRelativePath);
  }

  private async deleteRelativeDirectory(scope: InstallScope, relativeDirectory: string): Promise<void> {
    await this.storage.remove(scope, relativeDirectory);
  }

  private async readOptionalText(scope: InstallScope, relativePath: string): Promise<string | undefined> {
    const bytes = await this.storage.readFile(scope, relativePath);
    return bytes === undefined ? undefined : Buffer.from(bytes).toString("utf8");
  }

  private async writeText(scope: InstallScope, relativePath: string, content: string): Promise<void> {
    await this.storage.writeFileAtomic(scope, relativePath, Buffer.from(content, "utf8"));
  }
}

function sameInstalledRecord(left: InstalledPackage, right: InstalledPackage | undefined): boolean {
  return right !== undefined
    && left.id === right.id
    && left.platform === right.platform
    && left.scope === right.scope
    && left.installedAt === right.installedAt
    && left.installedPath === right.installedPath;
}

function isClaudeFlatFilePackage(pkg: MarketplacePackage): boolean {
  return pkg.manifest.type === "command" || pkg.manifest.type === "agent" || pkg.manifest.type === "rule";
}

function codexAgentContribution(
  pkg: MarketplacePackage,
  platform: Platform,
  files: readonly PackageFile[],
  config: MarketplaceConfig
): Extract<ManagedConfigContribution, { readonly kind: "codex-agent" }> | undefined {
  if (platform !== "codex" || pkg.manifest.type !== "agent") return undefined;
  const expectedEntrypoint = `${pkg.manifest.id}.toml`;
  if ((pkg.manifest.platformEntrypoints?.[platform] ?? pkg.manifest.entrypoint) !== expectedEntrypoint) {
    throw new Error(`Codex agent '${pkg.manifest.id}' entrypoint must be '${expectedEntrypoint}'.`);
  }
  const entrypoint = files.find((file) => file.relativePath === expectedEntrypoint);
  if (!entrypoint) throw new Error(`Codex agent '${pkg.manifest.id}' is missing entrypoint '${expectedEntrypoint}'.`);
  return {
    kind: "codex-agent",
    configPath: codexAgentConfigRelativePath(pkg.manifest.id, config.platformPathOverrides),
    contentSha256: sha256(entrypoint.content)
  };
}

function sameOptionalBytes(left: Uint8Array | undefined, right: Uint8Array | undefined): boolean {
  return left === undefined || right === undefined ? left === right : Buffer.from(left).equals(Buffer.from(right));
}

function decodeJournalBytes(content: unknown, hash: unknown): Uint8Array {
  if (typeof content !== "string" || typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash) || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(content)) throw new Error("Invalid OpenCode agent recovery content.");
  const bytes = Buffer.from(content, "base64");
  if (sha256(bytes) !== hash) throw new Error("OpenCode agent recovery content hash mismatch.");
  return bytes;
}

function isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return !(error && typeof error === "object" && "code" in error && error.code === "ESRCH"); }
}

function samePackageFiles(left: readonly PackageFile[] | undefined, right: readonly PackageFile[] | undefined): boolean {
  if (!left || !right) return left === right;
  return left.length === right.length && left.every((file, index) => file.relativePath === right[index].relativePath && sameOptionalBytes(file.content, right[index].content));
}

function sha256(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

function isOffloaded(installed: InstalledPackage): boolean {
  return installed.installedPath === offloadRelativePath(installed.platform, installed.type, installed.id);
}

function isCanonicalInstalledPath(installed: InstalledPackage, config: MarketplaceConfig): boolean {
  if (installed.harnessBundle) {
    return installed.platform === "deepseek-harness" && installed.scope === "global"
      && (installed.installedPath === installRelativePath(installed.platform, installed.type, installed.id, config.platformPathOverrides)
        || isOffloaded(installed));
  }
  if (installed.type === "mcp") {
    return installed.scope === "global"
      && installed.installedPath === mcpConfigRelativePath(installed.platform)
      && (installed.managedPayloadPath === undefined
        || (installed.sourceId !== undefined && installed.managedPayloadPath === mcpPayloadRelativePath(installed.platform, installed.sourceId, installed.id)));
  }
  if (installed.scope === "cloud") {
    return installed.installedPath === cloudInstallPath(installed.platform, installed.type, installed.id);
  }
  if (installed.scope !== "workspace" && installed.scope !== "global") {
    return false;
  }
  return installed.installedPath === installRelativePath(installed.platform, installed.type, installed.id, config.platformPathOverrides, installed.scope)
    || isOffloaded(installed);
}

function managedMcpConfig(installed: InstalledPackage | undefined): Extract<ManagedConfigContribution, { readonly kind: "mcp" }> | undefined {
  return installed?.managedConfig?.kind === "mcp" ? installed.managedConfig : undefined;
}

function sourceRepository(pkg: MarketplacePackage): string {
  return repositoryIdentity(pkg.source);
}

function sourceMetadata(pkg: MarketplacePackage): Pick<InstalledPackage, "sourceId" | "qualifiedName" | "group" | "sourceRevision"> {
  return {
    sourceId: pkg.source.id,
    qualifiedName: pkg.manifest.qualifiedName,
    group: pkg.manifest.group,
    sourceRevision: pkg.sourceRevision
  };
}

interface MigrationJournal {
  readonly operationId: string;
  readonly previous: Pick<InstalledPackage, "id" | "qualifiedName" | "sourceId" | "sourceRepo" | "sourceBranch" | "sourcePath" | "type" | "platform" | "scope" | "installedPath">;
  readonly next: Pick<InstalledPackage, "id" | "sourceId" | "platform" | "scope">;
  readonly targetPath: string;
  readonly payloadBackup?: string;
  readonly configPath?: string;
  readonly configBackup?: string;
}

interface PreparedMcpPayload {
  readonly path: string;
  readonly backupPath?: string;
}

function migrationJournalPrevious(installed: InstalledPackage): MigrationJournal["previous"] {
  return { id: installed.id, ...(installed.qualifiedName === undefined ? {} : { qualifiedName: installed.qualifiedName }), ...(installed.sourceId === undefined ? {} : { sourceId: installed.sourceId }), sourceRepo: installed.sourceRepo, sourceBranch: installed.sourceBranch, sourcePath: installed.sourcePath, type: installed.type, platform: installed.platform, scope: installed.scope, installedPath: installed.installedPath };
}

function migrationJournalNext(installed: InstalledPackage): MigrationJournal["next"] {
  return { id: installed.id, ...(installed.sourceId === undefined ? {} : { sourceId: installed.sourceId }), platform: installed.platform, scope: installed.scope };
}

function isMigrationJournalPrevious(value: MigrationJournal["previous"]): boolean {
  return typeof value.id === "string" && typeof value.sourceRepo === "string" && typeof value.sourceBranch === "string" && typeof value.sourcePath === "string" && typeof value.type === "string" && typeof value.platform === "string" && typeof value.scope === "string" && typeof value.installedPath === "string" && (value.qualifiedName === undefined || typeof value.qualifiedName === "string") && (value.sourceId === undefined || typeof value.sourceId === "string");
}

function isMigrationJournalNext(value: MigrationJournal["next"]): boolean {
  return typeof value.id === "string" && typeof value.platform === "string" && typeof value.scope === "string" && (value.sourceId === undefined || typeof value.sourceId === "string");
}

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function migrationJournalPath(): string { return ".ai_marketplace/migration-journal.json"; }
function migrationConfigPath(installed: InstalledPackage): string | undefined {
  if (installed.type === "mcp") return mcpConfigRelativePath(installed.platform);
  return installed.type === "hook" && installed.platform === "claude" ? ".claude/settings.json" : undefined;
}
function migrationSnapshot(installed: InstalledPackage): PackageMigrationSnapshot {
  return { id: installed.id, qualifiedName: installed.qualifiedName ?? installed.id, ...(installed.sourceId === undefined ? {} : { sourceId: installed.sourceId }), version: installed.version, repository: installed.sourceRepo, branch: installed.sourceBranch, path: installed.sourcePath };
}
function migrationSnapshotForPackage(pkg: MarketplacePackage): PackageMigrationSnapshot {
  return { id: pkg.manifest.id, qualifiedName: pkg.manifest.qualifiedName, sourceId: pkg.source.id, version: pkg.manifest.version, repository: sourceRepository(pkg), branch: pkg.source.branch, path: pkg.sourcePath };
}
