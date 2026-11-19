import { Notice, Platform, Plugin } from "obsidian";
import { ensurePersonalPasskey, getValidAccessToken } from "./auth";
import { GoogleDriveClient } from "./driveClient";
import { GDriveSyncSettingTab } from "./settings";
import { SyncEngine } from "./syncEngine";
import {
  DEFAULT_SETTINGS,
  GDriveSyncSettings,
  hasAuthCredentials,
  SyncProgressState,
} from "./types";

class LiveProgressNotice {
  private notice: Notice;
  private titleEl: HTMLElement;
  private percentEl: HTMLElement;
  private fillEl: HTMLElement;
  private fileEl: HTMLElement;
  private statsEl: HTMLElement;
  private stopBtn: HTMLButtonElement;

  constructor(onStopClick: () => void) {
    this.notice = new Notice("", 0);
    const root = this.notice.noticeEl;
    root.empty();
    root.addClass("gdrive-notice-box");

    const header = root.createDiv({ cls: "gdrive-progress-header" });
    this.titleEl = header.createSpan({ text: "🔄 กำลังซิงก์ Google Drive..." });
    this.percentEl = header.createSpan({ text: "0%" });

    const track = root.createDiv({ cls: "gdrive-progress-track" });
    this.fillEl = track.createDiv({ cls: "gdrive-progress-fill" });
    this.fillEl.style.width = "0%";

    this.fileEl = root.createDiv({
      cls: "gdrive-progress-file",
      text: "กำลังเตรียมความพร้อม...",
    });

    const footer = root.createDiv({ cls: "gdrive-progress-stats" });
    this.statsEl = footer.createSpan({ text: "⬆️ 0 | ⬇️ 0 | ⏭️ 0" });

    this.stopBtn = footer.createEl("button", {
      text: "⏹️ หยุดพัก",
      attr: { style: "padding: 2px 8px; font-size: 0.85em; height: auto;" },
    });
    this.stopBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.stopBtn.disabled = true;
      this.stopBtn.textContent = "กำลังบันทึก...";
      onStopClick();
    });
  }

  public update(state: SyncProgressState): void {
    if (state.phase === "syncing" && state.total > 0) {
      this.titleEl.textContent = `🔄 กำลังซิงก์ (${state.current}/${state.total})`;
      this.percentEl.textContent = `${state.percent}%`;
    } else {
      this.titleEl.textContent = `🔄 ${state.message}`;
      this.percentEl.textContent = `${state.percent}%`;
    }
    this.fillEl.style.width = `${state.percent}%`;
    this.fileEl.textContent = state.currentFile ? `📄 ${state.currentFile}` : state.message;
    this.statsEl.textContent = `⬆️ ${state.uploaded}  ⬇️ ${state.downloaded}  ⏭️ ${state.skipped}`;
  }

  public close(): void {
    this.notice.hide();
  }
}

export default class GDriveSyncPlugin extends Plugin {
  settings: GDriveSyncSettings = DEFAULT_SETTINGS;
  driveClient!: GoogleDriveClient;
  syncEngine!: SyncEngine;
  isSyncing = false;
  currentProgress: SyncProgressState | null = null;
  lastSyncLogs: string[] = [];
  private statusBarEl: HTMLElement | null = null;
  private autoSyncIntervalId: number | null = null;
  private progressListeners = new Set<(state: SyncProgressState | null) => void>();

  async onload(): Promise<void> {
    await this.loadSettings();
    ensurePersonalPasskey(this.settings);
    await this.saveSettings();

    this.driveClient = new GoogleDriveClient(() =>
      getValidAccessToken(this.settings, () => this.saveSettings())
    );

    this.syncEngine = new SyncEngine(
      this.app,
      this.driveClient,
      () => this.settings,
      () => this.saveSettings()
    );

    // Ribbon Icon (works on both Desktop & Mobile sidebar)
    this.addRibbonIcon("cloud", "Google Drive: ซิงก์ข้อมูล 2 ทาง (2-Way Sync)", async () => {
      await this.triggerSync(true);
    });

    // Status bar (Desktop only)
    if (Platform.isDesktopApp) {
      this.statusBarEl = this.addStatusBarItem();
      this.updateStatusBar("GDrive: พร้อมซิงก์");
      this.statusBarEl.style.cursor = "pointer";
      this.statusBarEl.setAttr("title", "คลิกเพื่อซิงก์กับ Google Drive ส่วนตัวทันที");
      this.statusBarEl.addEventListener("click", () => {
        this.triggerSync(true);
      });
    }

    // Commands
    this.addCommand({
      id: "gdrive-run-two-way-sync",
      name: "ซิงก์ข้อมูล 2 ทางทันที (Run Two-Way Sync Now)",
      callback: async () => {
        await this.triggerSync(true);
      },
    });

    this.addCommand({
      id: "gdrive-stop-sync",
      name: "หยุดพักการซิงก์และบันทึกความคืบหน้า (Stop Current Sync)",
      callback: () => {
        this.requestStopSync();
      },
    });

    this.addCommand({
      id: "gdrive-propagate-all-vaults",
      name: "ติดตั้งและแชร์การเชื่อมต่อ Google Drive ไปยังทุก Vault ในคอมเครื่องนี้",
      callback: async () => {
        await this.propagateToAllDesktopVaults();
      },
    });

    // Settings Tab
    this.addSettingTab(new GDriveSyncSettingTab(this.app, this));

    // Configure Auto-Sync Timer
    this.configureAutoSyncTimer();

    // Optional Startup Sync
    if (this.settings.syncOnStartup && hasAuthCredentials(this.settings)) {
      window.setTimeout(() => {
        this.triggerSync(false);
      }, 3500);
    }
  }

  onunload(): void {
    if (this.autoSyncIntervalId !== null) {
      window.clearInterval(this.autoSyncIntervalId);
      this.autoSyncIntervalId = null;
    }
  }

  public onProgressChange(listener: (state: SyncProgressState | null) => void): () => void {
    this.progressListeners.add(listener);
    return () => {
      this.progressListeners.delete(listener);
    };
  }

  private emitProgress(state: SyncProgressState | null): void {
    this.currentProgress = state;
    for (const fn of this.progressListeners) {
      try {
        fn(state);
      } catch {
        // ignore listener error
      }
    }
  }

  public requestStopSync(): void {
    if (this.isSyncing) {
      this.syncEngine.requestAbort();
      new Notice("กำลังหยุดพักการซิงก์และบันทึกความคืบหน้าปัจจุบัน...");
    }
  }

  private updateStatusBar(text: string): void {
    if (this.statusBarEl) {
      this.statusBarEl.setText(text);
    }
  }

  public configureAutoSyncTimer(): void {
    if (this.autoSyncIntervalId !== null) {
      window.clearInterval(this.autoSyncIntervalId);
      this.autoSyncIntervalId = null;
    }

    const mins = this.settings.autoSyncIntervalMinutes;
    if (mins > 0) {
      const ms = mins * 60 * 1000;
      this.autoSyncIntervalId = window.setInterval(() => {
        if (hasAuthCredentials(this.settings) && !this.isSyncing) {
          this.triggerSync(false);
        }
      }, ms);
      this.registerInterval(this.autoSyncIntervalId);
    }
  }

  public async triggerSync(isManual = true): Promise<void> {
    if (this.isSyncing) {
      if (isManual) new Notice("กำลังซิงก์ข้อมูลกับ Google Drive อยู่แล้ว ดูหลอดความคืบหน้าที่มุมจอได้เลยครับ");
      return;
    }

    if (!hasAuthCredentials(this.settings)) {
      if (isManual) {
        new Notice("ยังไม่ได้เชื่อมต่อ Google Drive ส่วนตัว กรุณาไปที่ Settings > Google Drive Sync (2-Way)");
      }
      return;
    }

    this.isSyncing = true;
    this.updateStatusBar("GDrive: กำลังซิงก์ 0%...");

    let liveNotice: LiveProgressNotice | null = null;
    if (isManual || this.settings.showLiveProgressNotice) {
      liveNotice = new LiveProgressNotice(() => this.requestStopSync());
    }

    try {
      const result = await this.syncEngine.runTwoWaySync((state) => {
        this.emitProgress(state);
        liveNotice?.update(state);

        if (state.phase === "syncing" && state.total > 0) {
          this.updateStatusBar(
            `GDrive: ${state.percent}% (${state.current}/${state.total}) ⬆️${state.uploaded} ⬇️${state.downloaded}`
          );
        } else {
          this.updateStatusBar(`GDrive: ${state.message}`);
        }
      });

      this.lastSyncLogs = result.logs;
      const timeStr = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      this.updateStatusBar(
        result.aborted ? `GDrive: หยุดพักเมื่อ ${timeStr}` : `GDrive: ซิงก์แล้ว ${timeStr}`
      );

      liveNotice?.close();
      liveNotice = null;
      this.emitProgress(null);

      const shouldNotifyCompletion =
        isManual || this.settings.notifyOnAutoSync || result.errors.length > 0;

      if (shouldNotifyCompletion) {
        const prefix = result.aborted
          ? `⏹️ หยุดพักการซิงก์ Google Drive (บันทึกความคืบหน้าแล้ว)`
          : isManual
          ? `✅ Google Drive Sync สำเร็จ! (${timeStr})`
          : `🔄 Auto-Sync Google Drive สำเร็จแล้ว! (${timeStr})`;

        const errPart = result.errors.length > 0 ? ` | ❌ ผิดพลาด: ${result.errors.length}` : "";
        new Notice(
          `${prefix}\n⬆️ อัปโหลด: ${result.uploaded} | ⬇️ ดาวน์โหลด: ${result.downloaded} | ⏭️ ตรงกันแล้ว: ${result.skipped} ไฟล์${
            result.conflicts > 0 ? ` | ⚠️ ชนกัน: ${result.conflicts}` : ""
          }${errPart}`,
          7000
        );
      }
    } catch (err: any) {
      liveNotice?.close();
      liveNotice = null;
      this.emitProgress(null);

      const msg = err?.message || String(err);
      this.lastSyncLogs.push(`[ERROR] ${msg}`);
      this.updateStatusBar("GDrive: ซิงก์ผิดพลาด");
      new Notice(`❌ Google Drive Sync ล้มเหลว: ${msg}`, 8000);
    } finally {
      this.isSyncing = false;
      this.emitProgress(null);
    }
  }

  public async propagateToAllDesktopVaults(): Promise<void> {
    const req = (window as unknown as { require?: (mod: string) => any }).require;
    if (!Platform.isDesktopApp || !req) {
      new Notice("ฟีเจอร์นี้ใช้สำหรับคัดลอกข้าม Vault บนคอมพิวเตอร์เท่านั้น บนมือถือให้ใช้ปุ่ม 'คัดลอก Auth Bundle'");
      return;
    }

    try {
      const fs = req("fs");
      const path = req("path");
      const os = req("os");

      const appData =
        process.env.APPDATA ||
        (process.platform === "darwin"
          ? path.join(os.homedir(), "Library", "Application Support")
          : path.join(os.homedir(), ".config"));

      const obsidianJsonPath = path.join(appData, "obsidian", "obsidian.json");
      if (!fs.existsSync(obsidianJsonPath)) {
        new Notice(`ไม่พบไฟล์ทะเบียน Vault ที่ ${obsidianJsonPath}`);
        return;
      }

      const obsConfig = JSON.parse(fs.readFileSync(obsidianJsonPath, "utf8"));
      const vaultsObj = obsConfig.vaults || {};

      const baseAdapter = this.app.vault.adapter as any;
      const currentVaultPath: string = baseAdapter.getBasePath ? baseAdapter.getBasePath() : "";
      const currentPluginDir = path.join(currentVaultPath, ".obsidian", "plugins", "obsidian-gdrive-sync");

      let updatedCount = 0;
      const vaultNames: string[] = [];

      for (const key of Object.keys(vaultsObj)) {
        const targetVaultPath: string = vaultsObj[key]?.path;
        if (!targetVaultPath || !fs.existsSync(targetVaultPath)) continue;

        const targetObsidianDir = path.join(targetVaultPath, ".obsidian");
        const targetPluginDir = path.join(targetObsidianDir, "plugins", "obsidian-gdrive-sync");
        fs.mkdirSync(targetPluginDir, { recursive: true });

        if (path.resolve(targetPluginDir) !== path.resolve(currentPluginDir)) {
          for (const file of ["main.js", "manifest.json", "styles.css"]) {
            const srcFile = path.join(currentPluginDir, file);
            const dstFile = path.join(targetPluginDir, file);
            if (fs.existsSync(srcFile)) {
              fs.copyFileSync(srcFile, dstFile);
            }
          }
        }

        const targetDataPath = path.join(targetPluginDir, "data.json");
        let existingData: Record<string, any> = {};
        if (fs.existsSync(targetDataPath)) {
          try {
            existingData = JSON.parse(fs.readFileSync(targetDataPath, "utf8"));
          } catch {
            existingData = {};
          }
        }

        const mergedData = {
          ...DEFAULT_SETTINGS,
          ...existingData,
          authMode: this.settings.authMode,
          appsScriptUrl: this.settings.appsScriptUrl,
          appsScriptPasskey: this.settings.appsScriptPasskey,
          clientId: this.settings.clientId,
          clientSecret: this.settings.clientSecret,
          accessToken: this.settings.accessToken,
          refreshToken: this.settings.refreshToken,
          tokenExpiresAt: this.settings.tokenExpiresAt,
          connectedEmail: this.settings.connectedEmail,
          remoteRootFolder: this.settings.remoteRootFolder,
          notifyOnAutoSync: this.settings.notifyOnAutoSync,
          showLiveProgressNotice: this.settings.showLiveProgressNotice,
        };
        fs.writeFileSync(targetDataPath, JSON.stringify(mergedData, null, 2), "utf8");

        const communityPluginsPath = path.join(targetObsidianDir, "community-plugins.json");
        let enabledList: string[] = [];
        if (fs.existsSync(communityPluginsPath)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(communityPluginsPath, "utf8"));
            if (Array.isArray(parsed)) enabledList = parsed;
          } catch {
            enabledList = [];
          }
        }
        if (!enabledList.includes("obsidian-gdrive-sync")) {
          enabledList.push("obsidian-gdrive-sync");
          fs.writeFileSync(communityPluginsPath, JSON.stringify(enabledList, null, 2), "utf8");
        }

        updatedCount++;
        vaultNames.push(path.basename(targetVaultPath));
      }

      new Notice(
        `อัปเดตปลั๊กอินและแชร์บัญชี Google Drive ส่วนตัวไปยัง ${updatedCount} Vaults สำเร็จ!\n(${vaultNames.join(", ")})`,
        7000
      );
    } catch (err: any) {
      new Notice(`เกิดข้อผิดพลาดในการซิงก์ข้าม Vault: ${err?.message || err}`);
    }
  }

  async loadSettings(): Promise<void> {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}
