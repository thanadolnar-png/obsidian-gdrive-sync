export type ConflictStrategy = "keep-both" | "prefer-newer" | "prefer-local" | "prefer-remote";
export type AuthMode = "personal-script" | "oauth";
export type SyncScopeMode = "all" | "selected";
export type SyncDirectionMode = "two-way" | "push-mirror" | "pull-mirror";

export const SHARED_HISTORY_FILENAME = ".gdrive-sync-history.json";

export interface SyncFileRecord {
  fileId: string;
  md5: string;
  localMtime: number;
  remoteMtime: number;
}

export interface SharedSyncHistoryEntry {
  id: string;
  timestamp: number;
  deviceName: string;
  platform: "desktop" | "mobile";
  vaultName: string;
  uploaded: number;
  downloaded: number;
  deletedLocal: number;
  deletedRemote: number;
  conflicts: number;
  skipped: number;
  status: "success" | "aborted" | "error";
  changedFiles: string[];
}

export interface SharedSyncMetadata {
  version: number;
  vaultName: string;
  lastSyncTime: number;
  lastSyncDevice: string;
  lastSyncPlatform: "desktop" | "mobile";
  lastSyncStatus: "success" | "aborted" | "error";
  lastUploaded: number;
  lastDownloaded: number;
  lastSkipped: number;
  lastConflicts: number;
  history: SharedSyncHistoryEntry[];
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

  deviceName: string;
  remoteRootFolder: string;
  vaultFolderName: string;
  rootFolderIdCache: string;

  syncScopeMode: SyncScopeMode;
  selectedFolders: string[];
  includeRootFilesInSelectedMode: boolean;
  syncDirectionMode: SyncDirectionMode;

  autoSyncIntervalMinutes: number;
  syncOnStartup: boolean;
  notifyOnAutoSync: boolean;
  showLiveProgressNotice: boolean;
  syncDeletions: boolean;
  conflictStrategy: ConflictStrategy;
  ignorePatterns: string[];

  lastSyncTime: number;
  sharedHistoryFileId: string;
  sharedMetadata: SharedSyncMetadata | null;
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

  deviceName: "",
  remoteRootFolder: "ObsidianVaults",
  vaultFolderName: "",
  rootFolderIdCache: "",

  syncScopeMode: "all",
  selectedFolders: [],
  includeRootFilesInSelectedMode: true,
  syncDirectionMode: "two-way",

  autoSyncIntervalMinutes: 0,
  syncOnStartup: false,
  notifyOnAutoSync: true,
  showLiveProgressNotice: true,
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
  sharedHistoryFileId: "",
  sharedMetadata: null,
  syncState: {},
};

export function isPathInSelectedScope(relativePath: string, settings: GDriveSyncSettings): boolean {
  if (settings.syncScopeMode !== "selected") {
    return true;
  }
  const clean = relativePath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!clean) return false;

  // Root-level file (not inside any subfolder)
  if (!clean.includes("/")) {
    return Boolean(settings.includeRootFilesInSelectedMode);
  }

  for (const rawFolder of settings.selectedFolders) {
    const folder = rawFolder.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!folder) continue;
    if (clean === folder || clean.startsWith(folder + "/")) {
      return true;
    }
  }
  return false;
}

export function shouldTraverseRemoteFolder(folderRelPath: string, settings: GDriveSyncSettings): boolean {
  if (settings.syncScopeMode !== "selected") {
    return true;
  }
  const clean = folderRelPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!clean) return true;

  for (const rawFolder of settings.selectedFolders) {
    const sel = rawFolder.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!sel) continue;
    // Exact match, child of selected folder, or parent leading down to selected folder
    if (clean === sel || clean.startsWith(sel + "/") || sel.startsWith(clean + "/")) {
      return true;
    }
  }
  return false;
}

export function isAuthConnected(settings: GDriveSyncSettings): boolean {
  if (settings.authMode === "personal-script") {
    return Boolean(settings.appsScriptUrl.trim() && settings.appsScriptPasskey.trim() && (settings.accessToken || settings.connectedEmail));
  }
  return Boolean(settings.refreshToken);
}

export function hasAuthCredentials(settings: GDriveSyncSettings): boolean {
  if (settings.authMode === "personal-script") {
    return Boolean(settings.appsScriptUrl.trim() && settings.appsScriptPasskey.trim());
  }
  return Boolean(settings.refreshToken || settings.accessToken);
}

export function formatRelativeTimeThai(timestamp: number): string {
  if (!timestamp || timestamp <= 0) return "ยังไม่เคยซิงก์";
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 45) return "เมื่อสักครู่นี้";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `เมื่อ ${diffMin} นาทีที่แล้ว`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) {
    const remMin = diffMin % 60;
    return remMin > 0 ? `เมื่อ ${diffHr} ชม. ${remMin} นาทีที่แล้ว` : `เมื่อ ${diffHr} ชั่วโมงที่แล้ว`;
  }
  const diffDay = Math.floor(diffHr / 24);
  return `เมื่อ ${diffDay} วันที่แล้ว`;
}

export function formatFullDateTimeThai(timestamp: number): string {
  if (!timestamp || timestamp <= 0) return "-";
  const d = new Date(timestamp);
  const dateStr = d.toLocaleDateString("th-TH", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
  const timeStr = d.toLocaleTimeString("th-TH", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  return `${dateStr} เวลา ${timeStr} (${formatRelativeTimeThai(timestamp)})`;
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
  changedFiles: string[];
  errors: string[];
  logs: string[];
}
