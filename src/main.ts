import { Notice, Platform, Plugin } from "obsidian";
import { ensurePersonalPasskey, getValidAccessToken } from "./auth";
import { GoogleDriveClient } from "./driveClient";
import { GDriveSyncSettingTab } from "./settings";
import { detectDefaultDeviceName, SyncEngine } from "./syncEngine";
import {
  DEFAULT_SETTINGS,
  formatRelativeTimeThai,
  GDriveSyncSettings,
  hasAuthCredentials,
  SyncDirectionMode,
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
  private wakeLockSentinel: any = null;
  private wasHiddenDuringSync = false;
  private resumeOnVisiblePending = false;

  private async acquireWakeLock(): Promise<void> {
    try {
      const nav = navigator as any;
      if (nav?.wakeLock?.request) {
        this.wakeLockSentinel = await nav.wakeLock.request("screen");
      }
    } catch {
      // Ignore if browser/OS does not grant wakeLock
    }
  }

  private async releaseWakeLock(): Promise<void> {
    try {
      if (this.wakeLockSentinel) {
        await this.wakeLockSentinel.release();
        this.wakeLockSentinel = null;
      }
    } catch {
      this.wakeLockSentinel = null;
    }
  }

  async onload(): Promise<void> {
    await this.loadSettings();
    ensurePersonalPasskey(this.settings);
    if (!this.settings.deviceName) {
      this.settings.deviceName = detectDefaultDeviceName();
    }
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
      this.refreshIdleStatusBar();
      this.statusBarEl.style.cursor = "pointer";
      this.statusBarEl.setAttr("title", "คลิกเพื่อซิงก์กับ Google Drive ส่วนตัวทันที");
      this.statusBarEl.addEventListener("click", () => {
        this.triggerSync(true);
      });

      // Keep relative "ซิงก์ล่าสุดเมื่อ X นาทีที่แล้ว" fresh every minute
      const statusRefreshId = window.setInterval(() => {
        if (!this.isSyncing) {
          this.refreshIdleStatusBar();
        }
      }, 60_000);
      this.registerInterval(statusRefreshId);
    }

    // Commands
    this.addCommand({
      id: "gdrive-run-two-way-sync",
      name: "ซิงก์ข้อมูลทันที (ตามโหมดที่ตั้งไว้)",
      callback: async () => {
        await this.triggerSync(true);
      },
    });

    this.addCommand({
      id: "gdrive-run-push-mirror",
      name: "⬆️ ซิงก์โดยยึดเครื่องนี้เป็นหลัก (Push Local -> Drive)",
      callback: async () => {
        await this.triggerSync(true, "push-mirror");
      },
    });

    this.addCommand({
      id: "gdrive-run-pull-mirror",
      name: "⬇️ ซิงก์โดยยึด Google Drive เป็นหลัก (Pull Drive -> Local)",
      callback: async () => {
        await this.triggerSync(true, "pull-mirror");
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
      id: "gdrive-refresh-shared-history",
      name: "ดึงประวัติการซิงก์ล่าสุดจาก Cloud (Desktop & Mobile Shared History)",
      callback: async () => {
        await this.refreshSharedHistoryFromCloud(false);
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

    // iPadOS / iOS / Mobile background lock-screen resilience & auto-resume
    this.registerDomEvent(document, "visibilitychange", async () => {
      if (document.visibilityState === "hidden") {
        if (this.isSyncing) {
          this.wasHiddenDuringSync = true;
          await this.saveSettings();
        }
      } else if (document.visibilityState === "visible") {
        if (this.isSyncing) {
          await this.acquireWakeLock();
        } else if (this.resumeOnVisiblePending) {
          this.resumeOnVisiblePending = false;
          new Notice("📱 เปิดหน้าจอกลับมาแล้ว: กำลังซิงก์ต่อจากจุดที่ค้างไว้อัตโนมัติ...");
          window.setTimeout(() => {
            if (!this.isSyncing) {
              this.triggerSync(true);
            }
          }, 1500);
        }
      }
    });

    // Background pull of shared cross-platform history on startup
    if (hasAuthCredentials(this.settings)) {
      window.setTimeout(async () => {
        await this.refreshSharedHistoryFromCloud(true);
        if (this.settings.syncOnStartup) {
          await this.triggerSync(false);
        }
      }, 2500);
    }
  }

  onunload(): void {
    this.releaseWakeLock();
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

  public refreshIdleStatusBar(): void {
    if (!this.statusBarEl || this.isSyncing) return;

    const shared = this.settings.sharedMetadata;
    const latestTime = Math.max(this.settings.lastSyncTime || 0, shared?.lastSyncTime || 0);

    if (latestTime <= 0) {
      this.updateStatusBar("GDrive: ยังไม่เคยซิงก์");
      return;
    }

    const timeStr = new Date(latestTime).toLocaleTimeString("th-TH", {
      hour: "2-digit",
      minute: "2-digit",
    });
    const relStr = formatRelativeTimeThai(latestTime);
    const deviceLabel =
      shared && shared.lastSyncTime >= this.settings.lastSyncTime
        ? ` • ${shared.lastSyncPlatform === "mobile" ? "📱" : "💻"}${shared.lastSyncDevice}`
        : "";

    this.updateStatusBar(`GDrive: ซิงก์ล่าสุด ${timeStr} (${relStr}${deviceLabel})`);
  }

  public async refreshSharedHistoryFromCloud(silent = true): Promise<void> {
    if (!hasAuthCredentials(this.settings) || this.isSyncing) return;
    try {
      const meta = await this.syncEngine.fetchLatestSharedHistory();
      this.refreshIdleStatusBar();
      if (!silent) {
        if (meta && meta.lastSyncTime > 0) {
          const timeStr = new Date(meta.lastSyncTime).toLocaleString("th-TH");
          new Notice(
            `🌐 ประวัติล่าสุดจาก Cloud:\nซิงก์เมื่อ ${timeStr} (${formatRelativeTimeThai(
              meta.lastSyncTime
            )})\nโดยอุปกรณ์: ${meta.lastSyncPlatform === "mobile" ? "📱" : "💻"} ${meta.lastSyncDevice}`,
            6000
          );
        } else {
          new Notice("ยังไม่มีประวัติการซิงก์บน Cloud สำหรับ Vault นี้");
        }
      }
    } catch (err: any) {
      if (!silent) {
        new Notice(`ดึงประวัติจาก Cloud ไม่สำเร็จ: ${err?.message || err}`);
      }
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

  public async triggerSync(isManual = true, overrideDirection?: SyncDirectionMode): Promise<void> {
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
    this.wasHiddenDuringSync = false;
    this.resumeOnVisiblePending = false;
    await this.acquireWakeLock();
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
      }, overrideDirection);

      this.lastSyncLogs = result.logs;
      const timeStr = new Date().toLocaleTimeString("th-TH", { hour: "2-digit", minute: "2-digit" });

      liveNotice?.close();
      liveNotice = null;
      this.isSyncing = false;
      this.emitProgress(null);
      this.refreshIdleStatusBar();

      if (
        (result.aborted || result.errors.length > 0) &&
        (document.visibilityState === "hidden" || this.wasHiddenDuringSync)
      ) {
        this.resumeOnVisiblePending = true;
      }

      const shouldNotifyCompletion =
        isManual || this.settings.notifyOnAutoSync || result.errors.length > 0;

      if (shouldNotifyCompletion) {
        const deviceName = this.settings.deviceName || detectDefaultDeviceName();
        const prefix = result.aborted
          ? `⏹️ หยุดพักการซิงก์ Google Drive (${timeStr})`
          : isManual
          ? `✅ Google Drive Sync สำเร็จ! (${timeStr} • ${deviceName})`
          : `🔄 Auto-Sync Google Drive สำเร็จแล้ว! (${timeStr} • ${deviceName})`;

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
      this.isSyncing = false;
      this.emitProgress(null);

      if (document.visibilityState === "hidden" || this.wasHiddenDuringSync) {
        this.resumeOnVisiblePending = true;
      }

      const msg = err?.message || String(err);
      this.lastSyncLogs.push(`[ERROR] ${msg}`);
      this.updateStatusBar("GDrive: ซิงก์ผิดพลาด");
      new Notice(`❌ Google Drive Sync ล้มเหลว: ${msg}`, 8000);
    } finally {
      await this.releaseWakeLock();
      this.isSyncing = false;
      this.emitProgress(null);
      this.refreshIdleStatusBar();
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
