import { App, normalizePath, Platform, TFile } from "obsidian";
import { GoogleDriveClient } from "./driveClient";
import { md5ArrayBuffer } from "./md5";
import {
  GDriveSyncSettings,
  isPathInSelectedScope,
  RemoteFileEntry,
  SHARED_HISTORY_FILENAME,
  SharedSyncHistoryEntry,
  SharedSyncMetadata,
  shouldTraverseRemoteFolder,
  SyncDirectionMode,
  SyncFileRecord,
  SyncProgressState,
  SyncResultSummary,
} from "./types";

export function detectDefaultDeviceName(): string {
  if (Platform.isDesktopApp) {
    if (Platform.isWin) return "Desktop (Windows)";
    if (Platform.isMacOS) return "Desktop (macOS)";
    return "Desktop (Linux)";
  }
  if (Platform.isIosApp) return "Mobile (iOS / iPad)";
  if (Platform.isAndroidApp) return "Mobile (Android)";
  return "Mobile Device";
}

function globToRegExp(glob: string): RegExp {
  const normalized = glob.trim().replace(/\\/g, "/");
  let regexStr = "^";
  let i = 0;
  while (i < normalized.length) {
    const c = normalized[i];
    if (c === "*" && normalized[i + 1] === "*") {
      if (normalized[i + 2] === "/") {
        regexStr += "(?:.*/)?";
        i += 3;
        continue;
      } else {
        regexStr += ".*";
        i += 2;
        continue;
      }
    } else if (c === "*") {
      regexStr += "[^/]*";
    } else if (c === "?") {
      regexStr += "[^/]";
    } else if (".+^${}()|[]\\".includes(c)) {
      regexStr += "\\" + c;
    } else {
      regexStr += c;
    }
    i++;
  }
  regexStr += "$";
  return new RegExp(regexStr, "i");
}

function formatTimestampForConflict(date = new Date()): string {
  const pad = (n: number) => n.toString().padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

function buildConflictPath(relativePath: string): string {
  const stamp = formatTimestampForConflict();
  const lastSlash = relativePath.lastIndexOf("/");
  const dir = lastSlash >= 0 ? relativePath.slice(0, lastSlash + 1) : "";
  const filename = lastSlash >= 0 ? relativePath.slice(lastSlash + 1) : relativePath;
  const dotIdx = filename.lastIndexOf(".");
  if (dotIdx > 0) {
    return `${dir}${filename.slice(0, dotIdx)}.conflict-${stamp}${filename.slice(dotIdx)}`;
  }
  return `${dir}${filename}.conflict-${stamp}`;
}

export class SyncEngine {
  private app: App;
  private drive: GoogleDriveClient;
  private getSettings: () => GDriveSyncSettings;
  private saveSettings: () => Promise<void>;
  private abortRequested = false;

  constructor(
    app: App,
    drive: GoogleDriveClient,
    getSettings: () => GDriveSyncSettings,
    saveSettings: () => Promise<void>
  ) {
    this.app = app;
    this.drive = drive;
    this.getSettings = getSettings;
    this.saveSettings = saveSettings;
  }

  public requestAbort(): void {
    this.abortRequested = true;
  }

  private compileIgnoreMatchers(patterns: string[]): RegExp[] {
    return patterns
      .map((p) => p.trim())
      .filter((p) => p.length > 0 && !p.startsWith("#"))
      .map(globToRegExp);
  }

  private isIgnored(relativePath: string, matchers: RegExp[]): boolean {
    const clean = relativePath.replace(/\\/g, "/");
    if (clean === SHARED_HISTORY_FILENAME || clean.endsWith(`/${SHARED_HISTORY_FILENAME}`)) {
      return true;
    }
    return matchers.some((rx) => rx.test(clean));
  }

  private async ensureLocalParentFolder(relativePath: string): Promise<void> {
    const norm = normalizePath(relativePath);
    const lastSlash = norm.lastIndexOf("/");
    if (lastSlash <= 0) return;

    const folderPath = norm.slice(0, lastSlash);
    const parts = folderPath.split("/");
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      const exists = await this.app.vault.adapter.exists(current);
      if (!exists) {
        try {
          await this.app.vault.createFolder(current);
        } catch {
          // Ignore if already created concurrently
        }
      }
    }
  }

  private async getLocalMd5(file: TFile, stateRecord?: SyncFileRecord): Promise<string> {
    if (stateRecord && stateRecord.localMtime === file.stat.mtime && stateRecord.md5) {
      return stateRecord.md5;
    }
    const buf = await this.app.vault.readBinary(file);
    return md5ArrayBuffer(buf);
  }

  public async fetchLatestSharedHistory(): Promise<SharedSyncMetadata | null> {
    const settings = this.getSettings();
    const vaultName = (settings.vaultFolderName || this.app.vault.getName()).trim();
    const vaultRootId =
      settings.rootFolderIdCache ||
      (await this.drive.ensureVaultRootFolder(settings.remoteRootFolder, vaultName));
    settings.rootFolderIdCache = vaultRootId;

    const { fileId, metadata } = await this.drive.readSharedHistory(vaultRootId);
    if (fileId) {
      settings.sharedHistoryFileId = fileId;
    }
    if (metadata) {
      settings.sharedMetadata = metadata;
      await this.saveSettings();
    }
    return metadata;
  }

  public async fetchAvailableRemoteFolders(): Promise<string[]> {
    const settings = this.getSettings();
    const vaultName = (settings.vaultFolderName || this.app.vault.getName()).trim();
    const vaultRootId = await this.drive.ensureVaultRootFolder(settings.remoteRootFolder, vaultName);
    settings.rootFolderIdCache = vaultRootId;
    return await this.drive.listRemoteFolders(vaultRootId, 2);
  }

  public async cleanUnselectedLocalFiles(): Promise<number> {
    const settings = this.getSettings();
    if (settings.syncScopeMode !== "selected") {
      return 0;
    }
    const ignoreMatchers = this.compileIgnoreMatchers(settings.ignorePatterns);
    const allVaultFiles = this.app.vault.getFiles();
    let removedCount = 0;

    for (const file of allVaultFiles) {
      if (this.isIgnored(file.path, ignoreMatchers)) continue;
      if (!isPathInSelectedScope(file.path, settings)) {
        try {
          await this.app.vault.trash(file, true);
          delete settings.syncState[file.path];
          removedCount++;
        } catch {
          // ignore
        }
      }
    }
    await this.saveSettings();
    return removedCount;
  }

  private async recordSharedSyncHistory(
    vaultRootId: string,
    vaultName: string,
    summary: SyncResultSummary,
    timestamp: number
  ): Promise<void> {
    const settings = this.getSettings();
    const deviceName = (settings.deviceName || detectDefaultDeviceName()).trim();
    const platform: "desktop" | "mobile" = Platform.isDesktopApp ? "desktop" : "mobile";
    const status: "success" | "aborted" | "error" = summary.aborted
      ? "aborted"
      : summary.errors.length > 0
      ? "error"
      : "success";

    try {
      const { fileId, metadata: existing } = await this.drive.readSharedHistory(vaultRootId);
      const prevHistory = existing?.history && Array.isArray(existing.history) ? existing.history : [];

      const entry: SharedSyncHistoryEntry = {
        id: `${timestamp}-${Math.random().toString(36).slice(2, 7)}`,
        timestamp,
        deviceName,
        platform,
        vaultName,
        uploaded: summary.uploaded,
        downloaded: summary.downloaded,
        deletedLocal: summary.deletedLocal,
        deletedRemote: summary.deletedRemote,
        conflicts: summary.conflicts,
        skipped: summary.skipped,
        status,
        changedFiles: summary.changedFiles.slice(0, 40),
      };

      const newMetadata: SharedSyncMetadata = {
        version: 1,
        vaultName,
        lastSyncTime: timestamp,
        lastSyncDevice: deviceName,
        lastSyncPlatform: platform,
        lastSyncStatus: status,
        lastUploaded: summary.uploaded,
        lastDownloaded: summary.downloaded,
        lastSkipped: summary.skipped,
        lastConflicts: summary.conflicts,
        history: [entry, ...prevHistory].slice(0, 30),
      };

      const savedFileId = await this.drive.writeSharedHistory(
        vaultRootId,
        newMetadata,
        fileId || settings.sharedHistoryFileId || undefined
      );
      settings.sharedHistoryFileId = savedFileId;
      settings.sharedMetadata = newMetadata;
    } catch {
      // Non-fatal if writing shared metadata fails
    }
  }

  public async runTwoWaySync(
    onProgress?: (state: SyncProgressState) => void,
    overrideDirection?: SyncDirectionMode
  ): Promise<SyncResultSummary> {
    this.abortRequested = false;
    const settings = this.getSettings();
    const direction: SyncDirectionMode = overrideDirection || settings.syncDirectionMode || "two-way";
    const summary: SyncResultSummary = {
      uploaded: 0,
      downloaded: 0,
      deletedLocal: 0,
      deletedRemote: 0,
      conflicts: 0,
      skipped: 0,
      aborted: false,
      changedFiles: [],
      errors: [],
      logs: [],
    };

    const emit = (
      phase: SyncProgressState["phase"],
      current: number,
      total: number,
      currentFile: string,
      message: string
    ) => {
      const percent = total > 0 ? Math.min(100, Math.round((current / total) * 100)) : 0;
      onProgress?.({
        phase,
        current,
        total,
        percent,
        currentFile,
        message,
        uploaded: summary.uploaded,
        downloaded: summary.downloaded,
        skipped: summary.skipped,
        conflicts: summary.conflicts,
      });
    };

    const log = (msg: string) => {
      const time = new Date().toLocaleTimeString();
      summary.logs.push(`[${time}] ${msg}`);
    };

    const ignoreMatchers = this.compileIgnoreMatchers(settings.ignorePatterns);
    const vaultName = (settings.vaultFolderName || this.app.vault.getName()).trim();

    if (
      settings.syncScopeMode === "selected" &&
      settings.selectedFolders.length === 0 &&
      !settings.includeRootFilesInSelectedMode
    ) {
      throw new Error(
        "คุณเลือกโหมด 'เลือกซิงก์เฉพาะบางโฟลเดอร์' แต่ยังไม่ได้ติ๊กเลือกโฟลเดอร์ใดเลย กรุณาติ๊กเลือกโฟลเดอร์ในหน้าตั้งค่าก่อนกด Sync ครับ"
      );
    }

    const directionLabel =
      direction === "push-mirror"
        ? "⬆️ ยึดเครื่องนี้เป็นหลัก (Push Local -> Drive)"
        : direction === "pull-mirror"
        ? "⬇️ ยึด Google Drive เป็นหลัก (Pull Drive -> Local)"
        : "🔄 ซิงก์ 2 ทาง (Two-Way Sync)";

    emit("prepare", 0, 100, "", `กำลังเตรียมโฟลเดอร์ "${vaultName}" บน Google Drive...`);
    log(
      `เริ่มต้น ${directionLabel} สำหรับ Vault: "${vaultName}" (${
        settings.syncScopeMode === "selected"
          ? `โหมดเลือกเฉพาะโฟลเดอร์: ${settings.selectedFolders.join(", ") || "(เฉพาะไฟล์หน้าแรก)"}`
          : "โหมดซิงก์ทั้งหมด"
      })`
    );

    this.drive.clearCache();
    const vaultRootId = await this.drive.ensureVaultRootFolder(settings.remoteRootFolder, vaultName);
    settings.rootFolderIdCache = vaultRootId;

    emit("scan-remote", 5, 100, "", "กำลังสแกนรายการไฟล์บน Google Drive...");
    const rawRemoteMap = await this.drive.listAllRemoteFiles(
      vaultRootId,
      (filesFound, currentFolder) => {
        emit(
          "scan-remote",
          10,
          100,
          currentFolder,
          `กำลังสแกนบน Google Drive... (พบแล้ว ${filesFound} ไฟล์)`
        );
      },
      (folderRelPath) => shouldTraverseRemoteFolder(folderRelPath, settings)
    );

    // Extract shared history file ID if present on remote, and filter remoteMap by Selected Scope
    const sharedHistRemote = rawRemoteMap.get(SHARED_HISTORY_FILENAME);
    if (sharedHistRemote) {
      settings.sharedHistoryFileId = sharedHistRemote.id;
      rawRemoteMap.delete(SHARED_HISTORY_FILENAME);
    }

    const remoteMap = new Map<string, RemoteFileEntry>();
    for (const [p, entry] of rawRemoteMap.entries()) {
      if (!this.isIgnored(p, ignoreMatchers) && isPathInSelectedScope(p, settings)) {
        remoteMap.set(p, entry);
      }
    }

    log(`พบไฟล์บน Google Drive (ในขอบเขตที่เลือก) จำนวน ${remoteMap.size} ไฟล์`);

    emit("scan-local", 15, 100, "", "กำลังสแกนไฟล์ในเครื่อง...");
    const allVaultFiles = this.app.vault.getFiles();
    const localMap = new Map<string, TFile>();
    for (const f of allVaultFiles) {
      if (!this.isIgnored(f.path, ignoreMatchers) && isPathInSelectedScope(f.path, settings)) {
        localMap.set(f.path, f);
      }
    }
    log(`พบไฟล์ในเครื่อง (ในขอบเขตที่เลือก) จำนวน ${localMap.size} ไฟล์`);

    // Build union of all known paths inside the active sync scope
    const allPaths = new Set<string>();
    for (const p of localMap.keys()) allPaths.add(p);
    for (const p of remoteMap.keys()) allPaths.add(p);
    for (const p of Object.keys(settings.syncState)) {
      if (!this.isIgnored(p, ignoreMatchers) && isPathInSelectedScope(p, settings)) {
        allPaths.add(p);
      }
    }

    const sortedPaths = Array.from(allPaths).sort();
    const total = sortedPaths.length;
    let processed = 0;
    let changesSinceCheckpoint = 0;
    let consecutiveErrors = 0;

    const withRetry = async <T>(fn: () => Promise<T>, label: string): Promise<T> => {
      let lastErr: any;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          return await fn();
        } catch (err: any) {
          lastErr = err;
          if (this.abortRequested || attempt === 3) break;
          emit(
            "syncing",
            processed,
            total,
            `🔄 เน็ตสะดุด กำลังลองใหม่ครั้งที่ ${attempt}/2: ${label}`,
            `กำลังลองเชื่อมต่อใหม่ (${processed}/${total})`
          );
          await new Promise((r) => setTimeout(r, attempt * 1500));
        }
      }
      throw lastErr;
    };

    for (const path of sortedPaths) {
      if (this.abortRequested) {
        summary.aborted = true;
        log(`⏹️ ผู้ใช้สั่งหยุดพักการซิงก์ที่ไฟล์ (${processed}/${total}) — บันทึกความคืบหน้าเรียบร้อย`);
        break;
      }

      processed++;
      const localFile = localMap.get(path);
      const remoteEntry = remoteMap.get(path);
      const stateRecord = settings.syncState[path];

      emit("syncing", processed, total, path, `กำลังซิงก์ (${processed}/${total})`);

      try {
        if (localFile && remoteEntry) {
          // CASE A: Exists on BOTH Local and Remote
          const localMd5 = await this.getLocalMd5(localFile, stateRecord);

          if (localMd5 === remoteEntry.md5) {
            settings.syncState[path] = {
              fileId: remoteEntry.id,
              md5: localMd5,
              localMtime: localFile.stat.mtime,
              remoteMtime: remoteEntry.mtime,
            };
            summary.skipped++;
            consecutiveErrors = 0;
            continue;
          }

          const localChanged = !stateRecord || localMd5 !== stateRecord.md5;
          const remoteChanged = !stateRecord || remoteEntry.md5 !== stateRecord.md5;

          const shouldPush =
            direction === "push-mirror" || (direction === "two-way" && localChanged && !remoteChanged);
          const shouldPull =
            direction === "pull-mirror" || (direction === "two-way" && !localChanged && remoteChanged);

          if (shouldPush) {
            emit("syncing", processed, total, `⬆️ อัปโหลด: ${path}`, `กำลังอัปโหลด (${processed}/${total})`);
            const content = await this.app.vault.readBinary(localFile);
            const up = await withRetry(
              () => this.drive.uploadFile(vaultRootId, path, content, remoteEntry.id),
              path
            );
            settings.syncState[path] = {
              fileId: up.id,
              md5: up.md5 || localMd5,
              localMtime: localFile.stat.mtime,
              remoteMtime: up.mtime,
            };
            summary.uploaded++;
            summary.changedFiles.push(`⬆️ ${path}`);
            changesSinceCheckpoint++;
            log(`⬆️ อัปเดตขึ้น Drive: ${path}`);
          } else if (shouldPull) {
            emit("syncing", processed, total, `⬇️ ดาวน์โหลด: ${path}`, `กำลังดาวน์โหลด (${processed}/${total})`);
            const buf = await withRetry(() => this.drive.downloadFile(remoteEntry.id), path);
            await this.app.vault.modifyBinary(localFile, buf);
            const updatedStat = await this.app.vault.adapter.stat(normalizePath(path));
            settings.syncState[path] = {
              fileId: remoteEntry.id,
              md5: remoteEntry.md5,
              localMtime: updatedStat?.mtime || Date.now(),
              remoteMtime: remoteEntry.mtime,
            };
            summary.downloaded++;
            summary.changedFiles.push(`⬇️ ${path}`);
            changesSinceCheckpoint++;
            log(`⬇️ ดาวน์โหลดอัปเดตลงเครื่อง: ${path}`);
          } else {
            emit("syncing", processed, total, `⚠️ แก้ชนกัน: ${path}`, `กำลังจัดการ Conflict (${processed}/${total})`);
            await withRetry(
              () =>
                this.resolveConflict(
                  vaultRootId,
                  path,
                  localFile,
                  localMd5,
                  remoteEntry,
                  settings,
                  summary,
                  log
                ),
              path
            );
            summary.changedFiles.push(`⚠️ ${path}`);
            changesSinceCheckpoint++;
          }
        } else if (localFile && !remoteEntry) {
          // CASE B: Exists ONLY on Local
          const localMd5 = await this.getLocalMd5(localFile, stateRecord);

          const shouldTrashLocal =
            direction === "pull-mirror" ||
            (direction === "two-way" && stateRecord && localMd5 === stateRecord.md5 && settings.syncDeletions);

          if (shouldTrashLocal) {
            await this.app.vault.trash(localFile, true);
            delete settings.syncState[path];
            summary.deletedLocal++;
            summary.changedFiles.push(`🗑️(เครื่อง) ${path}`);
            changesSinceCheckpoint++;
            log(
              direction === "pull-mirror"
                ? `🗑️ ย้ายลงถังขยะในเครื่อง (ไม่มีบน Drive — โหมดยึด Drive เป็นหลัก): ${path}`
                : `🗑️ ย้ายลงถังขยะในเครื่อง (ถูกลบบน Drive): ${path}`
            );
          } else {
            emit("syncing", processed, total, `⬆️ อัปโหลดใหม่: ${path}`, `กำลังอัปโหลด (${processed}/${total})`);
            const content = await this.app.vault.readBinary(localFile);
            const up = await withRetry(() => this.drive.uploadFile(vaultRootId, path, content), path);
            settings.syncState[path] = {
              fileId: up.id,
              md5: up.md5 || localMd5,
              localMtime: localFile.stat.mtime,
              remoteMtime: up.mtime,
            };
            summary.uploaded++;
            summary.changedFiles.push(`⬆️ ${path}`);
            changesSinceCheckpoint++;
            log(`⬆️ อัปโหลดไฟล์ใหม่ขึ้น Drive: ${path}`);
          }
        } else if (!localFile && remoteEntry) {
          // CASE C: Exists ONLY on Remote
          const shouldTrashRemote =
            direction === "push-mirror" ||
            (direction === "two-way" && stateRecord && remoteEntry.md5 === stateRecord.md5 && settings.syncDeletions);

          if (shouldTrashRemote) {
            await withRetry(() => this.drive.trashFile(remoteEntry.id), path);
            delete settings.syncState[path];
            summary.deletedRemote++;
            summary.changedFiles.push(`🗑️(Drive) ${path}`);
            changesSinceCheckpoint++;
            log(
              direction === "push-mirror"
                ? `🗑️ ย้ายไฟล์บน Drive ลงถังขยะ (ไม่มีในเครื่อง — โหมดยึดเครื่องนี้เป็นหลัก): ${path}`
                : `🗑️ ย้ายไฟล์บน Drive ลงถังขยะ (ถูกลบในเครื่อง): ${path}`
            );
          } else {
            emit("syncing", processed, total, `⬇️ ดาวน์โหลดใหม่: ${path}`, `กำลังดาวน์โหลด (${processed}/${total})`);
            const buf = await withRetry(() => this.drive.downloadFile(remoteEntry.id), path);
            await this.ensureLocalParentFolder(path);
            const normPath = normalizePath(path);
            await this.app.vault.adapter.writeBinary(normPath, buf);
            const stat = await this.app.vault.adapter.stat(normPath);
            settings.syncState[path] = {
              fileId: remoteEntry.id,
              md5: remoteEntry.md5,
              localMtime: stat?.mtime || Date.now(),
              remoteMtime: remoteEntry.mtime,
            };
            summary.downloaded++;
            summary.changedFiles.push(`⬇️ ${path}`);
            changesSinceCheckpoint++;
            log(`⬇️ ดาวน์โหลดไฟล์ใหม่จาก Drive: ${path}`);
          }
        } else {
          delete settings.syncState[path];
        }

        consecutiveErrors = 0;

        if (changesSinceCheckpoint >= 5) {
          await this.saveSettings();
          changesSinceCheckpoint = 0;
        }
      } catch (err: any) {
        consecutiveErrors++;
        const errMsg = `${path}: ${err?.message || err}`;
        summary.errors.push(errMsg);
        log(`❌ ข้อผิดพลาดที่ ${errMsg}`);

        // Save progress immediately whenever an error occurs
        await this.saveSettings();
        changesSinceCheckpoint = 0;

        if (consecutiveErrors >= 3) {
          summary.aborted = true;
          log(
            `⚠️ อินเทอร์เน็ตอาจหลุดการเชื่อมต่อ (ล้มเหลวติดต่อกัน 3 ไฟล์) — ระบบบันทึกความคืบหน้าที่ซิงก์เสร็จแล้วทั้งหมดไว้เรียบร้อย เมื่อเน็ตกลับมาสามารถกด Sync ต่อจากจุดเดิมได้ทันที`
          );
          break;
        }
      }
    }

    const finishedAt = Date.now();
    settings.lastSyncTime = finishedAt;

    emit(
      "syncing",
      processed,
      total,
      SHARED_HISTORY_FILENAME,
      "กำลังบันทึกประวัติการซิงก์ร่วมกันบน Cloud (Desktop & Mobile)..."
    );
    await this.recordSharedSyncHistory(vaultRootId, vaultName, summary, finishedAt);
    await this.saveSettings();

    emit(
      summary.aborted ? "aborted" : "done",
      processed,
      total,
      "",
      summary.aborted ? "หยุดพักการซิงก์แล้ว (บันทึกความคืบหน้าเรียบร้อย)" : "ซิงก์เสร็จสมบูรณ์!"
    );

    log(
      `${summary.aborted ? "หยุดพัก" : "เสร็จสิ้น"}: อัปโหลด ${summary.uploaded}, ดาวน์โหลด ${summary.downloaded}, ` +
        `ลบในเครื่อง ${summary.deletedLocal}, ลบบน Drive ${summary.deletedRemote}, ` +
        `ชนกัน(Conflict) ${summary.conflicts}, ตรงกันแล้ว ${summary.skipped}`
    );

    return summary;
  }

  private async resolveConflict(
    vaultRootId: string,
    path: string,
    localFile: TFile,
    localMd5: string,
    remoteEntry: RemoteFileEntry,
    settings: GDriveSyncSettings,
    summary: SyncResultSummary,
    log: (msg: string) => void
  ): Promise<void> {
    let strategy = settings.conflictStrategy;

    if (strategy === "prefer-newer") {
      strategy = localFile.stat.mtime >= remoteEntry.mtime ? "prefer-local" : "prefer-remote";
    }

    if (strategy === "prefer-local") {
      const content = await this.app.vault.readBinary(localFile);
      const up = await this.drive.uploadFile(vaultRootId, path, content, remoteEntry.id);
      settings.syncState[path] = {
        fileId: up.id,
        md5: up.md5 || localMd5,
        localMtime: localFile.stat.mtime,
        remoteMtime: up.mtime,
      };
      summary.conflicts++;
      summary.uploaded++;
      log(`⚠️ Conflict (ยึดไฟล์ในเครื่องเป็นหลัก): ${path}`);
      return;
    }

    if (strategy === "prefer-remote") {
      const buf = await this.drive.downloadFile(remoteEntry.id);
      await this.app.vault.modifyBinary(localFile, buf);
      const stat = await this.app.vault.adapter.stat(normalizePath(path));
      settings.syncState[path] = {
        fileId: remoteEntry.id,
        md5: remoteEntry.md5,
        localMtime: stat?.mtime || Date.now(),
        remoteMtime: remoteEntry.mtime,
      };
      summary.conflicts++;
      summary.downloaded++;
      log(`⚠️ Conflict (ยึดไฟล์บน Drive เป็นหลัก): ${path}`);
      return;
    }

    const conflictPath = buildConflictPath(path);
    const remoteBuf = await this.drive.downloadFile(remoteEntry.id);
    await this.ensureLocalParentFolder(conflictPath);
    const normConflictPath = normalizePath(conflictPath);
    await this.app.vault.adapter.writeBinary(normConflictPath, remoteBuf);
    const conflictStat = await this.app.vault.adapter.stat(normConflictPath);

    const conflictUp = await this.drive.uploadFile(vaultRootId, conflictPath, remoteBuf);
    settings.syncState[conflictPath] = {
      fileId: conflictUp.id,
      md5: conflictUp.md5 || remoteEntry.md5,
      localMtime: conflictStat?.mtime || Date.now(),
      remoteMtime: conflictUp.mtime,
    };

    const localContent = await this.app.vault.readBinary(localFile);
    const mainUp = await this.drive.uploadFile(vaultRootId, path, localContent, remoteEntry.id);
    settings.syncState[path] = {
      fileId: mainUp.id,
      md5: mainUp.md5 || localMd5,
      localMtime: localFile.stat.mtime,
      remoteMtime: mainUp.mtime,
    };

    summary.conflicts++;
    log(`⚠️ Conflict (เก็บทั้งคู่): แยกไฟล์จาก Drive เป็น ${conflictPath}`);
  }
}
