export type ConflictStrategy = "keep-both" | "prefer-newer" | "prefer-local" | "prefer-remote";
export type AuthMode = "personal-script" | "oauth";

export interface SyncFileRecord {
  fileId: string;
  md5: string;
  localMtime: number;
  remoteMtime: number;
}

export interface GDriveSyncSettings {
  authMode: AuthMode;
  appsScriptUrl: string;
  appsScriptPasskey: string;

  clientId: string;
  clientSecret: string;
  accessToken: string;
  refreshToken: string;
  tokenExpiresAt: number;
  connectedEmail: string;

  remoteRootFolder: string;
  vaultFolderName: string;
  rootFolderIdCache: string;

  autoSyncIntervalMinutes: number;
  notifyOnAutoSync: boolean;
  syncOnStartup: boolean;
  syncDeletions: boolean;
  conflictStrategy: ConflictStrategy;
  ignorePatterns: string[];

  lastSyncTime: number;
  syncState: Record<string, SyncFileRecord>;
}

export const DEFAULT_SETTINGS: GDriveSyncSettings = {
  authMode: "personal-script",
  appsScriptUrl: "",
  appsScriptPasskey: "",

  clientId: "",
  clientSecret: "",
  accessToken: "",
  refreshToken: "",
  tokenExpiresAt: 0,
  connectedEmail: "",

  remoteRootFolder: "ObsidianVaults",
  vaultFolderName: "",
  rootFolderIdCache: "",

  autoSyncIntervalMinutes: 0,
  notifyOnAutoSync: true,
  syncOnStartup: false,
  syncDeletions: true,
  conflictStrategy: "keep-both",
  ignorePatterns: [
    ".git/**",
    ".trash/**",
    "node_modules/**",
    ".obsidian/workspace*.json",
    ".obsidian/plugins/obsidian-gdrive-sync/**",
    "**/.DS_Store",
    "**/Thumbs.db",
  ],

  lastSyncTime: 0,
  syncState: {},
};

export function isAuthConnected(settings: GDriveSyncSettings): boolean {
  if (settings.authMode === "personal-script") {
    return Boolean(settings.appsScriptUrl.trim() && settings.accessToken);
  }
  return Boolean(settings.refreshToken);
}

export function hasAuthCredentials(settings: GDriveSyncSettings): boolean {
  if (settings.authMode === "personal-script") {
    return Boolean(settings.appsScriptUrl.trim() && settings.appsScriptPasskey.trim());
  }
  return Boolean(settings.refreshToken || settings.accessToken);
}

export interface DriveItem {
  id: string;
  name: string;
  mimeType: string;
  md5Checksum?: string;
  modifiedTime: string;
  parents?: string[];
  size?: string;
}

export interface RemoteFileEntry {
  id: string;
  relativePath: string;
  md5: string;
  mtime: number;
  size: number;
}

export interface SyncProgressState {
  phase: "prepare" | "scan-remote" | "scan-local" | "syncing" | "done" | "aborted" | "error";
  current: number;
  total: number;
  percent: number;
  currentFile: string;
  message: string;
  uploaded: number;
  downloaded: number;
  skipped: number;
  conflicts: number;
}

export interface SyncResultSummary {
  uploaded: number;
  downloaded: number;
  deletedLocal: number;
  deletedRemote: number;
  conflicts: number;
  skipped: number;
  aborted?: boolean;
  errors: string[];
  logs: string[];
}
