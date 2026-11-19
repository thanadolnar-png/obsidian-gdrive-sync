import { App, normalizePath, TFile } from "obsidian";
import { GoogleDriveClient } from "./driveClient";
import { md5ArrayBuffer } from "./md5";
import {
  GDriveSyncSettings,
  RemoteFileEntry,
  SyncFileRecord,
  SyncProgressState,
  SyncResultSummary,
} from "./types";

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

  public async runTwoWaySync(
    onProgress?: (state: SyncProgressState) => void
  ): Promise<SyncResultSummary> {
    this.abortRequested = false;
    const settings = this.getSettings();
    const summary: SyncResultSummary = {
      uploaded: 0,
      downloaded: 0,
      deletedLocal: 0,
      deletedRemote: 0,
      conflicts: 0,
      skipped: 0,
      aborted: false,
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

    emit("prepare", 0, 100, "", `กำลังเตรียมโฟลเดอร์ "${vaultName}" บน Google Drive...`);
    log(`เริ่มต้น Two-Way Sync สำหรับ Vault: "${vaultName}"`);

    this.drive.clearCache();
    const vaultRootId = await this.drive.ensureVaultRootFolder(settings.remoteRootFolder, vaultName);
    settings.rootFolderIdCache = vaultRootId;

    emit("scan-remote", 5, 100, "", "กำลังสแกนรายการไฟล์บน Google Drive...");
    const remoteMap = await this.drive.listAllRemoteFiles(
      vaultRootId,
      (filesFound, currentFolder) => {
        emit(
          "scan-remote",
          10,
          100,
          currentFolder,
          `กำลังสแกนบน Google Drive... (พบแล้ว ${filesFound} ไฟล์)`
        );
      }
    );
    log(`พบไฟล์บน Google Drive จำนวน ${remoteMap.size} ไฟล์`);

    emit("scan-local", 15, 100, "", "กำลังสแกนไฟล์ในเครื่อง...");
    const allVaultFiles = this.app.vault.getFiles();
    const localMap = new Map<string, TFile>();
    for (const f of allVaultFiles) {
      if (!this.isIgnored(f.path, ignoreMatchers)) {
        localMap.set(f.path, f);
      }
    }
    log(`พบไฟล์ในเครื่อง (ที่ไม่ถูก Ignore) จำนวน ${localMap.size} ไฟล์`);

    // Build union of all known paths
    const allPaths = new Set<string>();
    for (const p of localMap.keys()) allPaths.add(p);
    for (const p of remoteMap.keys()) {
      if (!this.isIgnored(p, ignoreMatchers)) {
        allPaths.add(p);
      }
    }
    for (const p of Object.keys(settings.syncState)) {
      if (!this.isIgnored(p, ignoreMatchers)) {
        allPaths.add(p);
      }
    }

    const sortedPaths = Array.from(allPaths).sort();
    const total = sortedPaths.length;
    let processed = 0;
    let changesSinceCheckpoint = 0;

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

      emit(
        "syncing",
        processed,
        total,
        path,
        `กำลังซิงก์ (${processed}/${total})`
      );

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
            continue;
          }

          const localChanged = !stateRecord || localMd5 !== stateRecord.md5;
          const remoteChanged = !stateRecord || remoteEntry.md5 !== stateRecord.md5;

          if (localChanged && !remoteChanged) {
            emit("syncing", processed, total, `⬆️ อัปโหลด: ${path}`, `กำลังอัปโหลด (${processed}/${total})`);
            const content = await this.app.vault.readBinary(localFile);
            const up = await this.drive.uploadFile(vaultRootId, path, content, remoteEntry.id);
            settings.syncState[path] = {
              fileId: up.id,
              md5: up.md5 || localMd5,
              localMtime: localFile.stat.mtime,
              remoteMtime: up.mtime,
            };
            summary.uploaded++;
            changesSinceCheckpoint++;
            log(`⬆️ อัปเดตขึ้น Drive: ${path}`);
          } else if (!localChanged && remoteChanged) {
            emit("syncing", processed, total, `⬇️ ดาวน์โหลด: ${path}`, `กำลังดาวน์โหลด (${processed}/${total})`);
            const buf = await this.drive.downloadFile(remoteEntry.id);
            await this.app.vault.modifyBinary(localFile, buf);
            const updatedStat = await this.app.vault.adapter.stat(normalizePath(path));
            settings.syncState[path] = {
              fileId: remoteEntry.id,
              md5: remoteEntry.md5,
              localMtime: updatedStat?.mtime || Date.now(),
              remoteMtime: remoteEntry.mtime,
            };
            summary.downloaded++;
            changesSinceCheckpoint++;
            log(`⬇️ ดาวน์โหลดอัปเดตลงเครื่อง: ${path}`);
          } else {
            emit("syncing", processed, total, `⚠️ แก้ชนกัน: ${path}`, `กำลังจัดการ Conflict (${processed}/${total})`);
            await this.resolveConflict(
              vaultRootId,
              path,
              localFile,
              localMd5,
              remoteEntry,
              settings,
              summary,
              log
            );
            changesSinceCheckpoint++;
          }
        } else if (localFile && !remoteEntry) {
          // CASE B: Exists ONLY on Local
          const localMd5 = await this.getLocalMd5(localFile, stateRecord);

          if (stateRecord && localMd5 === stateRecord.md5 && settings.syncDeletions) {
            await this.app.vault.trash(localFile, true);
            delete settings.syncState[path];
            summary.deletedLocal++;
            changesSinceCheckpoint++;
            log(`🗑️ ย้ายลงถังขยะในเครื่อง (ถูกลบบน Drive): ${path}`);
          } else {
            emit("syncing", processed, total, `⬆️ อัปโหลดใหม่: ${path}`, `กำลังอัปโหลด (${processed}/${total})`);
            const content = await this.app.vault.readBinary(localFile);
            const up = await this.drive.uploadFile(vaultRootId, path, content);
            settings.syncState[path] = {
              fileId: up.id,
              md5: up.md5 || localMd5,
              localMtime: localFile.stat.mtime,
              remoteMtime: up.mtime,
            };
            summary.uploaded++;
            changesSinceCheckpoint++;
            log(`⬆️ อัปโหลดไฟล์ใหม่ขึ้น Drive: ${path}`);
          }
        } else if (!localFile && remoteEntry) {
          // CASE C: Exists ONLY on Remote
          if (stateRecord && remoteEntry.md5 === stateRecord.md5 && settings.syncDeletions) {
            await this.drive.trashFile(remoteEntry.id);
            delete settings.syncState[path];
            summary.deletedRemote++;
            changesSinceCheckpoint++;
            log(`🗑️ ย้ายไฟล์บน Drive ลงถังขยะ (ถูกลบในเครื่อง): ${path}`);
          } else {
            emit("syncing", processed, total, `⬇️ ดาวน์โหลดใหม่: ${path}`, `กำลังดาวน์โหลด (${processed}/${total})`);
            const buf = await this.drive.downloadFile(remoteEntry.id);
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
            changesSinceCheckpoint++;
            log(`⬇️ ดาวน์โหลดไฟล์ใหม่จาก Drive: ${path}`);
          }
        } else {
          delete settings.syncState[path];
        }

        // Save checkpoint every 5 changed files so progress is never lost
        if (changesSinceCheckpoint >= 5) {
          await this.saveSettings();
          changesSinceCheckpoint = 0;
        }
      } catch (err: any) {
        const errMsg = `${path}: ${err?.message || err}`;
        summary.errors.push(errMsg);
        log(`❌ ข้อผิดพลาดที่ ${errMsg}`);
      }
    }

    settings.lastSyncTime = Date.now();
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

    // Default: "keep-both"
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
