import type { InstallScope, MarketplaceConfig, McpScriptAction, PackageFile, Platform, RepositoryConfig, RepositoryProvider } from "./types/packages";

export interface MarketplaceStorage {
  /** Serialize recovery with host mutations; reentrant inside an existing operation lock. */
  withRecoveryLock?<T>(scope: InstallScope, action: () => Promise<T>): Promise<T>;
  /** Identity of the resolved global OpenCode configuration directory. */
  openCodeConfigRoot?(): { readonly identity: string; readonly isDefault: boolean };
  /** Resolve a safe local path for host-native references, when supported. */
  resolveLocalPath?(scope: InstallScope, relativePath: string): Promise<string>;
  readFile(scope: InstallScope, relativePath: string): Promise<Uint8Array | undefined>;
  exists(scope: InstallScope, relativePath: string): Promise<boolean>;
  writeFile(scope: InstallScope, relativePath: string, content: Uint8Array): Promise<void>;
  writeFileAtomic(scope: InstallScope, relativePath: string, content: Uint8Array): Promise<void>;
  replaceDirectory(scope: InstallScope, relativePath: string, files: readonly PackageFile[]): Promise<void>;
  move(scope: InstallScope, fromRelativePath: string, toRelativePath: string): Promise<void>;
  remove(scope: InstallScope, relativePath: string): Promise<void>;
  /** Enumerate managed payload files, rejecting symlinks, for exact ownership checks. */
  listFiles?(scope: InstallScope, relativePath: string): Promise<readonly string[]>;
}

export interface MarketplaceConfigProvider {
  read(): MarketplaceConfig;
}

export type RepositoryCredentialKind = "bearer" | "basic-pat" | "private-token";

export interface RepositoryCredential {
  readonly kind: RepositoryCredentialKind;
  readonly token: string;
  readonly source?: string;
}

export interface CredentialProvider {
  sharedCredentials(provider: RepositoryProvider): Promise<readonly RepositoryCredential[]>;
  sourceCredentials(source: RepositoryConfig): Promise<readonly RepositoryCredential[]>;
}

export interface MarketplaceLogger {
  log(message: string): void;
}

export interface McpScriptRequest {
  readonly scope: "global";
  readonly packagePath: string;
  readonly script: "install.py" | "uninstall.py";
  readonly action: McpScriptAction;
  readonly platform: Platform;
  readonly timeoutMs: number;
}

/** Host adapter for executing a validated Python script without a shell. */
export interface McpScriptRunner {
  run(request: McpScriptRequest): Promise<void>;
}

/** Host-owned bridge to the Harness profile package manager. */
export interface HarnessProfileManager {
  ensureBridge(profile: string): Promise<void>;
  add(profile: string, bundleName: string, payloadRelativePath: string): Promise<void>;
  remove(profile: string, bundleName: string, payloadRelativePath: string): Promise<void>;
  addPresetRoot?(profile: string, bundlePath: string, presetRoot: string, alreadyOwned: boolean): Promise<void>;
  removePresetRoot?(profile: string, bundlePath: string, presetRoot: string): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };
