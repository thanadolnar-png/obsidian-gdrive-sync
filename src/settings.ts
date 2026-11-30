import { App, Modal, Notice, Platform, PluginSettingTab, Setting, TFolder } from "obsidian";
import {
  ensurePersonalPasskey,
  exchangeCodeForTokens,
  exportAuthBundle,
  fetchTokenFromPersonalScript,
  generatePersonalAppsScriptCode,
  importAuthBundle,
  LOOPBACK_REDIRECT_URI,
  normalizeAppsScriptUrl,
  startDesktopLoopbackAuth,
} from "./auth";
import GDriveSyncPlugin from "./main";
import { detectDefaultDeviceName } from "./syncEngine";
import {
  AuthMode,
  ConflictStrategy,
  formatFullDateTimeThai,
  hasAuthCredentials,
  isAuthConnected,
  SyncDirectionMode,
  SyncProgressState,
  SyncScopeMode,
} from "./types";

export class PersonalScriptGuideModal extends Modal {
  private code: string;

  constructor(app: App, code: string) {
    super(app);
    this.code = code;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl("h3", { text: "โค้ดเชื่อมต่อ Google Drive ส่วนตัว (ไม่ต้องใช้ Google Cloud)" });

    const steps = contentEl.createDiv({ cls: "gdrive-help-card" });
    steps.innerHTML = `
      <b>วิธีทำทีละขั้นตอน (ทำครั้งเดียว ใช้ได้ทั้งคอมและมือถือ):</b>
      <ol style="margin: 6px 0 0 18px; padding: 0;">
        <li>กดปุ่ม <b>"คัดลอกโค้ดด้านล่าง"</b> แล้วเปิดเว็บ <a href="https://script.google.com/home" target="_blank">script.google.com</a> (ล็อกอินด้วย Gmail ส่วนตัวของคุณ)</li>
        <li>กดปุ่ม <b>"+ โครงการใหม่ (New project)"</b> มุมซ้ายบน</li>
        <li>ลบโค้ดเดิมในหน้าจอออกทั้งหมด แล้ววางโค้ดที่คัดลอกไปลงแทน จากนั้นกด <b>Ctrl+S</b> เพื่อบันทึก</li>
        <li>กดปุ่มสีน้ำเงินมุมขวาบน <b>"การทำให้ใช้งานได้ (Deploy)"</b> &rarr; เลือก <b>"การทำให้ใช้งานได้รายการใหม่ (New deployment)"</b></li>
        <li>คลิกไอคอนรูปเฟือง ⚙️ ข้างคำว่าเลือกประเภท &rarr; เลือก <b>"เว็บแอป (Web app)"</b></li>
        <li>ตั้งค่า 2 ช่องนี้:
          <ul>
            <li><b>ดำเนินการในฐานะ (Execute as):</b> เลือก <b>"ฉัน (Me)"</b></li>
            <li><b>ผู้ที่มีสิทธิ์เข้าถึง (Who has access):</b> เลือก <b>"ทุกคน (Anyone)"</b></li>
          </ul>
        </li>
        <li>กดปุ่ม <b>"ทำให้ใช้งานได้ (Deploy)"</b> &rarr; กด <b>"ให้สิทธิ์เข้าถึง (Authorize access)"</b> &rarr; เลือกบัญชี Gmail ของคุณ (หากขึ้นหน้าเตือน Google hasn't verified this app ให้กด <b>Advanced / ขั้นสูง</b> &rarr; <b>Go to ... (unsafe)</b> &rarr; <b>Allow / อนุญาต</b>)</li>
        <li>คัดลอกลิงก์ <b>Web app URL</b> (ที่ลงท้ายด้วย <code>/exec</code>) กลับมาวางในช่องตั้งค่าของ Obsidian ได้เลยครับ!</li>
      </ol>
    `;

    const copyBtn = contentEl.createEl("button", {
      text: "คัดลอกโค้ดด้านล่าง",
      cls: "mod-cta",
      attr: { style: "margin-bottom: 10px;" },
    });
    copyBtn.addEventListener("click", async () => {
      await navigator.clipboard.writeText(this.code);
      new Notice("คัดลอกโค้ดสำหรับ Google Drive ส่วนตัวเรียบร้อยแล้ว!");
    });

    const pre = contentEl.createEl("textarea", {
      cls: "gdrive-log-box",
      attr: { rows: "12", readonly: "true", style: "width: 100%;" },
    });
    pre.value = this.code;
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export class ManualAuthCodeModal extends Modal {
  private plugin: GDriveSyncPlugin;
  private verifier: string;
  private authUrl: string;
  private onDone: () => void;

  constructor(app: App, plugin: GDriveSyncPlugin, authUrl: string, verifier: string, onDone: () => void) {
    super(app);
    this.plugin = plugin;
    this.authUrl = authUrl;
    this.verifier = verifier;
    this.onDone = onDone;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl("h3", { text: "ยืนยันตัวตน Google Drive" });

    const info = contentEl.createDiv({ cls: "gdrive-help-card" });
    info.innerHTML = Platform.isDesktopApp
      ? `ระบบได้เปิดหน้าเว็บ Google Login ในเบราว์เซอร์แล้ว<br>• <b>บนคอมพิวเตอร์:</b> เมื่อกด "อนุญาต (Allow)" ระบบจะรับค่ากลับมาอัตโนมัติและหน้าต่างนี้จะปิดเอง<br>• <b>กรณีสำรอง / บนมือถือ:</b> หากเบราว์เซอร์ค้างที่หน้า <code>127.0.0.1:53682/callback?code=...</code> ให้คัดลอก URL ทั้งแถบด้านบนมาวางในช่องด้านล่างนี้ได้เลยครับ`
      : `บนมือถือ หลังจากกด "อนุญาต (Allow)" ในเบราว์เซอร์แล้ว หน้าเว็บจะเปลี่ยนไปที่ URL <code>http://127.0.0.1:53682/callback?code=...</code><br>ให้ <b>คัดลอก URL ทั้งหมดจากแถบที่อยู่ (Address Bar)</b> มาวางในช่องด้านล่างนี้ครับ`;

    const linkBtnDiv = contentEl.createDiv({ attr: { style: "margin-bottom: 12px;" } });
    const reopenBtn = linkBtnDiv.createEl("button", { text: "เปิดลิงก์ Google Login อีกครั้ง" });
    reopenBtn.addEventListener("click", () => {
      window.open(this.authUrl, "_blank");
    });

    const inputEl = contentEl.createEl("input", {
      type: "text",
      placeholder: "วาง URL (http://127.0.0.1:53682/callback?code=...) หรือ Code ที่นี่",
      cls: "gdrive-code-input",
    });

    const submitBtn = contentEl.createEl("button", {
      text: "ยืนยันรหัสเชื่อมต่อ",
      cls: "mod-cta",
    });

    submitBtn.addEventListener("click", async () => {
      const val = inputEl.value.trim();
      if (!val) {
        new Notice("กรุณาวาง URL หรือ Authorization Code ก่อนครับ");
        return;
      }
      submitBtn.disabled = true;
      submitBtn.textContent = "กำลังตรวจสอบ...";
      try {
        await exchangeCodeForTokens(this.plugin.settings, val, this.verifier, LOOPBACK_REDIRECT_URI);
        await this.plugin.saveSettings();
        new Notice(`เชื่อมต่อ Google Drive สำเร็จ (${this.plugin.settings.connectedEmail || "Connected"})`);
        this.onDone();
        this.close();
      } catch (err: any) {
        new Notice(`เชื่อมต่อไม่สำเร็จ: ${err?.message || err}`);
        submitBtn.disabled = false;
        submitBtn.textContent = "ยืนยันรหัสเชื่อมต่อ";
      }
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export class ImportAuthBundleModal extends Modal {
  private plugin: GDriveSyncPlugin;
  private onDone: () => void;

  constructor(app: App, plugin: GDriveSyncPlugin, onDone: () => void) {
    super(app);
    this.plugin = plugin;
    this.onDone = onDone;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h3", { text: "นำเข้า Auth Bundle (สำหรับมือถือหรือ Vault อื่น)" });
    contentEl.createEl("p", {
      text: "วางข้อความ Auth Bundle ที่กดคัดลอกจากเครื่องคอมพิวเตอร์ที่เชื่อมต่อ Google Drive แล้ว:",
    });

    const inputEl = contentEl.createEl("textarea", {
      cls: "gdrive-code-input",
      attr: { rows: "4", placeholder: "วางโค้ด Auth Bundle ที่นี่..." },
    });

    const btn = contentEl.createEl("button", { text: "นำเข้าการตั้งค่าและบัญชี", cls: "mod-cta" });
    btn.addEventListener("click", async () => {
      try {
        importAuthBundle(this.plugin.settings, inputEl.value);
        await this.plugin.saveSettings();
        new Notice("นำเข้าบัญชี Google Drive เรียบร้อยแล้ว!");
        this.onDone();
        this.close();
      } catch (err: any) {
        new Notice(`นำเข้าไม่สำเร็จ: ${err?.message || err}`);
      }
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export class GDriveSyncSettingTab extends PluginSettingTab {
  plugin: GDriveSyncPlugin;
  private unsubscribeProgress: (() => void) | null = null;
  private lastCloudPullAt = 0;
  private cachedRemoteFolders: string[] = [];

  constructor(app: App, plugin: GDriveSyncPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  hide(): void {
    if (this.unsubscribeProgress) {
      this.unsubscribeProgress();
      this.unsubscribeProgress = null;
    }
  }

  display(): void {
    if (this.unsubscribeProgress) {
      this.unsubscribeProgress();
      this.unsubscribeProgress = null;
    }

    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("gdrive-settings-root");

    const passkey = ensurePersonalPasskey(this.plugin.settings);

    containerEl.createEl("h2", { text: "Google Drive 2-Way Sync (ซิงก์ Google Drive ส่วนตัว)" });

    // Status Banner
    const isConnected = isAuthConnected(this.plugin.settings);
    const canSync = hasAuthCredentials(this.plugin.settings);
    const statusBanner = containerEl.createDiv({ cls: "gdrive-status-banner" });

    const leftStatus = statusBanner.createDiv({ cls: "gdrive-status-info" });
    leftStatus.createSpan({
      cls: `gdrive-status-badge ${isConnected ? "is-connected" : "is-disconnected"}`,
      text: isConnected
        ? `● เชื่อมต่อ Google Drive ส่วนตัวแล้ว (${this.plugin.settings.connectedEmail || "พร้อมซิงก์"})`
        : "● ยังไม่ได้เชื่อมต่อ Google Drive ส่วนตัว",
    });

    const shared = this.plugin.settings.sharedMetadata;
    const cloudTimeDiv = leftStatus.createDiv();
    cloudTimeDiv.style.fontSize = "0.85em";
    cloudTimeDiv.style.marginTop = "6px";
    cloudTimeDiv.style.color = "var(--text-normal)";

    if (shared && shared.lastSyncTime > 0) {
      const icon = shared.lastSyncPlatform === "mobile" ? "📱" : "💻";
      cloudTimeDiv.innerHTML =
        `🌐 <b>ซิงก์ล่าสุดร่วมกันทุกอุปกรณ์ (Cloud):</b> ${formatFullDateTimeThai(shared.lastSyncTime)}<br>` +
        `&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;โดยอุปกรณ์: <b>${icon} ${shared.lastSyncDevice}</b> ` +
        `(⬆️ ${shared.lastUploaded} | ⬇️ ${shared.lastDownloaded} | ⏭️ ${shared.lastSkipped})`;
    } else {
      cloudTimeDiv.innerHTML = `🌐 <b>ซิงก์ล่าสุดร่วมกันทุกอุปกรณ์ (Cloud):</b> ยังไม่มีประวัติบน Cloud`;
    }

    const localTimeDiv = leftStatus.createDiv({
      text:
        this.plugin.settings.lastSyncTime > 0
          ? `📍 ซิงก์ล่าสุดบนเครื่องนี้ (${this.plugin.settings.deviceName || detectDefaultDeviceName()}): ${formatFullDateTimeThai(
              this.plugin.settings.lastSyncTime
            )}`
          : `📍 ซิงก์ล่าสุดบนเครื่องนี้: ยังไม่เคยซิงก์จากเครื่องนี้`,
    });
    localTimeDiv.style.fontSize = "0.82em";
    localTimeDiv.style.color = "var(--text-muted)";
    localTimeDiv.style.marginTop = "4px";

    const actionBtnGroup = statusBanner.createDiv({ cls: "gdrive-status-actions" });

    const syncNowBtn = actionBtnGroup.createEl("button", {
      text: this.plugin.isSyncing ? "กำลังซิงก์อยู่..." : "Sync ตอนนี้เลย",
      cls: "mod-cta",
    });
    syncNowBtn.disabled = !canSync || this.plugin.isSyncing;
    syncNowBtn.addEventListener("click", async () => {
      syncNowBtn.disabled = true;
      syncNowBtn.textContent = "กำลังซิงก์อยู่...";
      await this.plugin.triggerSync(true);
      this.display();
    });

    const refreshHistoryBtn = actionBtnGroup.createEl("button", {
      text: "🔄 เช็คประวัติล่าสุดจาก Cloud",
    });
    refreshHistoryBtn.disabled = !canSync || this.plugin.isSyncing;
    refreshHistoryBtn.addEventListener("click", async () => {
      refreshHistoryBtn.disabled = true;
      refreshHistoryBtn.textContent = "กำลังดึงข้อมูล...";
      await this.plugin.refreshSharedHistoryFromCloud(false);
      this.lastCloudPullAt = Date.now();
      this.display();
    });

    // Auto-pull latest shared history from Cloud when opening Settings (throttled to once every 15s)
    if (canSync && !this.plugin.isSyncing && Date.now() - this.lastCloudPullAt > 15_000) {
      this.lastCloudPullAt = Date.now();
      this.plugin.refreshSharedHistoryFromCloud(true).then(() => {
        if (containerEl.isConnected) {
          this.display();
        }
      });
    }

    // Live Progress Card inside Settings Tab
    const progressCard = containerEl.createDiv({ cls: "gdrive-progress-card" });
    progressCard.style.display = this.plugin.isSyncing ? "block" : "none";

    const progHeader = progressCard.createDiv({ cls: "gdrive-progress-header" });
    const progTitle = progHeader.createSpan({ text: "🔄 กำลังซิงก์ข้อมูลกับ Google Drive ส่วนตัว..." });
    const progPercent = progHeader.createSpan({ text: "0%" });

    const progTrack = progressCard.createDiv({ cls: "gdrive-progress-track" });
    const progFill = progTrack.createDiv({ cls: "gdrive-progress-fill" });
    progFill.style.width = "0%";

    const progFile = progressCard.createDiv({
      cls: "gdrive-progress-file",
      text: "กำลังเริ่มต้น...",
    });

    const progFooter = progressCard.createDiv({ cls: "gdrive-progress-stats" });
    const progStats = progFooter.createSpan({
      text: "⬆️ อัปโหลด: 0 | ⬇️ ดาวน์โหลด: 0 | ⏭️ ตรงกันแล้ว: 0",
    });
    const stopBtn = progFooter.createEl("button", {
      text: "⏹️ หยุดพักการซิงก์ (บันทึกความคืบหน้า)",
    });
    stopBtn.addEventListener("click", () => {
      stopBtn.disabled = true;
      stopBtn.textContent = "กำลังหยุดและบันทึก...";
      this.plugin.requestStopSync();
    });

    const renderProgress = (state: SyncProgressState | null) => {
      if (!state) {
        progressCard.style.display = "none";
        syncNowBtn.disabled = !canSync;
        syncNowBtn.textContent = "Sync ตอนนี้เลย";
        return;
      }
      progressCard.style.display = "block";
      syncNowBtn.disabled = true;
      syncNowBtn.textContent = "กำลังซิงก์อยู่...";

      if (state.phase === "syncing" && state.total > 0) {
        progTitle.textContent = `🔄 กำลังซิงก์ไฟล์ (${state.current} / ${state.total} ไฟล์)`;
      } else {
        progTitle.textContent = `🔄 ${state.message}`;
      }
      progPercent.textContent = `${state.percent}%`;
      progFill.style.width = `${state.percent}%`;
      progFile.textContent = state.currentFile ? `ไฟล์ปัจจุบัน: ${state.currentFile}` : state.message;
      progStats.textContent = `⬆️ อัปโหลด: ${state.uploaded} | ⬇️ ดาวน์โหลด: ${state.downloaded} | ⏭️ ตรงกันแล้ว: ${state.skipped} | ⚠️ ชนกัน: ${state.conflicts}`;
    };

    if (this.plugin.currentProgress) {
      renderProgress(this.plugin.currentProgress);
    }
    this.unsubscribeProgress = this.plugin.onProgressChange(renderProgress);

    // Section 1: Connection Mode
    containerEl.createEl("h3", { text: "1. เชื่อมต่อกับ Google Drive ส่วนตัวของคุณ" });

    new Setting(containerEl)
      .setClass("gdrive-stacked-setting")
      .setName("รูปแบบการเชื่อมต่อ")
      .setDesc("แนะนำ 'Google Drive ส่วนตัว (Apps Script)' เพราะทำใน Drive ตัวเองได้เลย ไม่ต้องใช้ Google Cloud Console")
      .addDropdown((drop) =>
        drop
          .addOption("personal-script", "Google Drive ส่วนตัว (Apps Script — แนะนำ)")
          .addOption("oauth", "OAuth 2.0 ขั้นสูง (Client ID / Secret)")
          .setValue(this.plugin.settings.authMode)
          .onChange(async (value) => {
            this.plugin.settings.authMode = value as AuthMode;
            await this.plugin.saveSettings();
            this.display();
          })
      );

    if (this.plugin.settings.authMode === "personal-script") {
      const scriptCode = generatePersonalAppsScriptCode(passkey);

      const guideCard = containerEl.createDiv({ cls: "gdrive-help-card" });
      guideCard.innerHTML =
        `<b>เชื่อมต่อ Google Drive ส่วนตัวใน 3 ขั้นตอนง่ายๆ (ไม่ต้องสมัคร Google Cloud):</b><br>` +
        `1️⃣ กดปุ่ม <b>"1. คัดลอกโค้ดสคริปต์"</b> ด้านล่าง<br>` +
        `2️⃣ กดปุ่ม <b>"2. เปิด script.google.com"</b> &rarr; กด <b>โครงการใหม่ (New project)</b> &rarr; วางโค้ดทับทั้งหมด &rarr; กด <b>Deploy (การทำให้ใช้งานได้) &gt; New deployment &gt; Web app</b> (เลือก Execute as: <b>Me/ฉัน</b> และ Who has access: <b>Anyone/ทุกคน</b>)<br>` +
        `3️⃣ คัดลอกลิงก์ <b>Web app URL</b> ที่ได้มาวางในช่องด้านล่าง แล้วกด <b>"ทดสอบและเชื่อมต่อ"</b>`;

      new Setting(containerEl)
        .setClass("gdrive-stacked-setting")
        .setName("ขั้นที่ 1 & 2: นำโค้ดไปวางใน Google Apps Script ส่วนตัว")
        .setDesc("โค้ดนี้ฝังรหัสปลอดภัยเฉพาะเครื่องของคุณไว้แล้ว (ทำงานใน Google Drive ของคุณโดยตรง 100%)")
        .addButton((btn) =>
          btn
            .setButtonText("1. คัดลอกโค้ดสคริปต์")
            .setCta()
            .onClick(async () => {
              await navigator.clipboard.writeText(scriptCode);
              await this.plugin.saveSettings();
              new Notice("คัดลอกโค้ดเรียบร้อย! กดปุ่ม '2. เปิด script.google.com' เพื่อนำไปวางได้เลยครับ");
            })
        )
        .addButton((btn) =>
          btn.setButtonText("2. เปิด script.google.com").onClick(() => {
            window.open("https://script.google.com/home", "_blank");
          })
        )
        .addButton((btn) =>
          btn.setButtonText("ดูวิธีทำละเอียด & ดูโค้ด").onClick(() => {
            new PersonalScriptGuideModal(this.app, scriptCode).open();
          })
        );

      new Setting(containerEl)
        .setClass("gdrive-stacked-setting")
        .setName("ขั้นที่ 3: วางลิงก์ Web App URL จาก Google Apps Script")
        .setDesc("ลิงก์ที่ขึ้นต้นด้วย https://script.google.com/macros/s/... และลงท้ายด้วย /exec")
        .addText((text) => {
          text
            .setPlaceholder("https://script.google.com/macros/s/.../exec")
            .setValue(this.plugin.settings.appsScriptUrl)
            .onChange(async (value) => {
              this.plugin.settings.appsScriptUrl = normalizeAppsScriptUrl(value);
              await this.plugin.saveSettings();
            });
        })
        .addButton((btn) =>
          btn
            .setButtonText("ทดสอบและเชื่อมต่อ Google Drive ส่วนตัว")
            .setCta()
            .onClick(async () => {
              try {
                new Notice("กำลังเชื่อมต่อไปยัง Google Drive ส่วนตัวของคุณ...");
                await fetchTokenFromPersonalScript(this.plugin.settings, () => this.plugin.saveSettings());
                new Notice(
                  `เชื่อมต่อ Google Drive ส่วนตัวสำเร็จ! (${this.plugin.settings.connectedEmail || "Connected"})`
                );
                this.display();
              } catch (err: any) {
                new Notice(`เชื่อมต่อไม่สำเร็จ: ${err?.message || err}`, 8000);
              }
            })
        );

      new Setting(containerEl)
        .setName("รหัสลับส่วนตัว (Passkey)")
        .setDesc("ระบบสุ่มสร้างให้อัตโนมัติเพื่อป้องกันไม่ให้คนอื่นเรียกใช้ Web App ของคุณ (ต้องตรงกับ SECRET_PASSKEY ในสคริปต์)")
        .addText((text) =>
          text.setValue(this.plugin.settings.appsScriptPasskey).onChange(async (value) => {
            this.plugin.settings.appsScriptPasskey = value.trim();
            await this.plugin.saveSettings();
          })
        );
    } else {
      const guideCard = containerEl.createDiv({ cls: "gdrive-help-card" });
      guideCard.innerHTML = `<b>โหมด OAuth 2.0:</b> สำหรับผู้ที่มี OAuth Client ID ประเภท Desktop app (ใช้ Redirect URI <code>${LOOPBACK_REDIRECT_URI}</code>)`;

      new Setting(containerEl)
        .setName("Google OAuth Client ID")
        .setDesc("รูปแบบเช่น 123456789-xxxx.apps.googleusercontent.com")
        .addText((text) =>
          text
            .setPlaceholder("วาง Client ID ที่นี่...")
            .setValue(this.plugin.settings.clientId)
            .onChange(async (value) => {
              this.plugin.settings.clientId = value.trim();
              await this.plugin.saveSettings();
            })
        );

      new Setting(containerEl)
        .setName("Google OAuth Client Secret")
        .setDesc("รูปแบบเช่น GOCSPX-xxxxxxxxxxxxxxxx")
        .addText((text) => {
          text.inputEl.type = "password";
          text
            .setPlaceholder("วาง Client Secret ที่นี่...")
            .setValue(this.plugin.settings.clientSecret)
            .onChange(async (value) => {
              this.plugin.settings.clientSecret = value.trim();
              await this.plugin.saveSettings();
            });
        });

      new Setting(containerEl)
        .setName("เข้าสู่ระบบด้วย OAuth 2.0")
        .addButton((btn) =>
          btn
            .setButtonText(isConnected ? "เชื่อมต่อใหม่ (Re-login)" : "เชื่อมต่อ Google Drive")
            .setCta()
            .onClick(async () => {
              if (!this.plugin.settings.clientId || !this.plugin.settings.clientSecret) {
                new Notice("กรุณากรอก Client ID และ Client Secret ก่อนกดเชื่อมต่อครับ");
                return;
              }
              let modalRef: ManualAuthCodeModal | null = null;
              const { authUrl, verifier } = await startDesktopLoopbackAuth(
                this.plugin.settings,
                () => this.plugin.saveSettings(),
                () => {
                  if (modalRef) modalRef.close();
                  this.display();
                }
              );
              modalRef = new ManualAuthCodeModal(this.app, this.plugin, authUrl, verifier, () => {
                this.display();
              });
              modalRef.open();
            })
        );
    }

    // Multi-Vault & Mobile Auth Sharing
    new Setting(containerEl)
      .setClass("gdrive-stacked-setting")
      .setName("แชร์การเชื่อมต่อให้ครบทุก Vault / มือถือ")
      .setDesc("ตั้งค่าเสร็จแค่ Vault เดียว แล้วกดปุ่มนี้เพื่อส่งต่อการเชื่อมต่อไปยังทั้ง 7 Vault ในคอม หรือคัดลอกไปใส่มือถือได้ทันที")
      .addButton((btn) =>
        btn
          .setButtonText("ซิงก์ปลั๊กอิน & บัญชีไปทุก Vault ในคอมนี้")
          .setCta()
          .onClick(async () => {
            await this.plugin.propagateToAllDesktopVaults();
          })
      )
      .addButton((btn) =>
        btn.setButtonText("คัดลอก Auth Bundle (ไปใส่มือถือ)").onClick(async () => {
          if (!hasAuthCredentials(this.plugin.settings)) {
            new Notice("กรุณาตั้งค่าและทดสอบการเชื่อมต่อ Google Drive ให้สำเร็จก่อนครับ");
            return;
          }
          const bundle = exportAuthBundle(this.plugin.settings);
          await navigator.clipboard.writeText(bundle);
          new Notice("คัดลอก Auth Bundle ลง Clipboard แล้ว! นำไปกด 'นำเข้า Auth Bundle' บนมือถือได้เลย");
        })
      )
      .addButton((btn) =>
        btn.setButtonText("นำเข้า Auth Bundle").onClick(() => {
          new ImportAuthBundleModal(this.app, this.plugin, () => this.display()).open();
        })
      );

    // Section 2: Device & Folder Configuration
    containerEl.createEl("h3", { text: "2. ชื่ออุปกรณ์ & โฟลเดอร์ปลายทางบน Google Drive ส่วนตัว" });

    new Setting(containerEl)
      .setName("ชื่ออุปกรณ์นี้ (Device Name)")
      .setDesc("ชื่อที่จะแสดงในประวัติการซิงก์ร่วมกันทุกแพลตฟอร์ม เช่น 'PC บ้าน', 'Notebook', 'iPad', 'iPhone'")
      .addText((text) =>
        text
          .setPlaceholder(detectDefaultDeviceName())
          .setValue(this.plugin.settings.deviceName)
          .onChange(async (value) => {
            this.plugin.settings.deviceName = value.trim() || detectDefaultDeviceName();
            await this.plugin.saveSettings();
          })
      );

    const currentVaultName = this.app.vault.getName();
    const effectiveVaultFolder = this.plugin.settings.vaultFolderName || currentVaultName;

    new Setting(containerEl)
      .setName("โฟลเดอร์หลักบน Google Drive (Root Folder)")
      .setDesc(`ไฟล์ของ Vault นี้จะถูกเก็บไว้ใน Google Drive ส่วนตัวที่: My Drive/${this.plugin.settings.remoteRootFolder}/${effectiveVaultFolder}`)
      .addText((text) =>
        text
          .setPlaceholder("ObsidianVaults")
          .setValue(this.plugin.settings.remoteRootFolder)
          .onChange(async (value) => {
            this.plugin.settings.remoteRootFolder = value.trim() || "ObsidianVaults";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("ชื่อโฟลเดอร์ของ Vault นี้บน Drive")
      .setDesc(`เว้นว่างไว้เพื่อใช้ชื่อ Vault ปัจจุบันอัตโนมัติ ("${currentVaultName}") แยกไม่ปนกับ Vault อื่น`)
      .addText((text) =>
        text
          .setPlaceholder(currentVaultName)
          .setValue(this.plugin.settings.vaultFolderName)
          .onChange(async (value) => {
            this.plugin.settings.vaultFolderName = value.trim();
            await this.plugin.saveSettings();
          })
      );

    // Selective Sync (Full Vault vs Selected Folders)
    new Setting(containerEl)
      .setClass("gdrive-stacked-setting")
      .setName("ขอบเขตการซิงก์ของอุปกรณ์นี้ (Sync Scope)")
      .setDesc(
        "บนมือถือ/iPad ที่พื้นที่จำกัด แนะนำให้เลือก 'เลือกซิงก์เฉพาะบางโฟลเดอร์' (โฟลเดอร์อื่นที่ไม่ได้เลือกจะยังอยู่บน Google Drive ครบ 100% ไม่ถูกลบ)"
      )
      .addDropdown((drop) =>
        drop
          .addOption("all", "ซิงก์ทั้ง Vault ทั้งหมด (Full Vault Sync)")
          .addOption("selected", "เลือกซิงก์เฉพาะบางโฟลเดอร์ (Selective Sync)")
          .setValue(this.plugin.settings.syncScopeMode || "all")
          .onChange(async (value) => {
            this.plugin.settings.syncScopeMode = value as SyncScopeMode;
            await this.plugin.saveSettings();
            this.display();
          })
      );

    if (this.plugin.settings.syncScopeMode === "selected") {
      const selectiveHelp = containerEl.createDiv({ cls: "gdrive-help-card" });
      selectiveHelp.innerHTML =
        `📂 <b>โหมดเลือกซิงก์เฉพาะบางโฟลเดอร์ (Selective Sync):</b><br>` +
        `• อุปกรณ์นี้จะดาวน์โหลดและอัปโหลด <b>เฉพาะโฟลเดอร์ที่คุณติ๊กเลือกด้านล่างเท่านั้น</b> เพื่อประหยัดพื้นที่ความจำเครื่อง<br>` +
        `• โฟลเดอร์อื่นๆ ที่ไม่ได้ติ๊กเลือกจะ <b>ไม่ถูกลบบน Google Drive เด็ดขาด</b><br>` +
        `• หากเพิ่งลงแอปบนมือถือ/iPad เครื่องใหม่ที่ยังไม่มีโฟลเดอร์ในเครื่อง ให้กดปุ่ม <b>"☁️ ดึงรายชื่อโฟลเดอร์จาก Google Drive"</b> ด้านล่างเพื่อติ๊กเลือกโฟลเดอร์ที่ต้องการดึงลงมาได้เลยครับ`;

      new Setting(containerEl)
        .setName("ซิงก์ไฟล์หน้าแรกสุดที่อยู่นอกโฟลเดอร์ด้วย (Include Root Files)")
        .setDesc("ซิงก์ไฟล์ .md ที่วางอยู่หน้าแรกสุดของ Vault (ไม่ได้อยู่ในโฟลเดอร์ย่อย)")
        .addToggle((toggle) =>
          toggle.setValue(this.plugin.settings.includeRootFilesInSelectedMode).onChange(async (val) => {
            this.plugin.settings.includeRootFilesInSelectedMode = val;
            await this.plugin.saveSettings();
          })
        );

      new Setting(containerEl)
        .setClass("gdrive-stacked-setting")
        .setName(`จัดการรายชื่อโฟลเดอร์ที่เลือกซิงก์ (เลือกแล้ว ${this.plugin.settings.selectedFolders.length} โฟลเดอร์)`)
        .setDesc("ดึงรายชื่อโฟลเดอร์จาก Google Drive หรือจัดการพื้นที่ความจำเครื่องได้จากปุ่มด้านล่าง")
        .addButton((btn) =>
          btn
            .setButtonText("☁️ ดึงรายชื่อโฟลเดอร์จาก Google Drive")
            .setCta()
            .onClick(async () => {
              if (!canSync) {
                new Notice("กรุณาเชื่อมต่อ Google Drive ก่อนดึงรายชื่อโฟลเดอร์ครับ");
                return;
              }
              btn.setDisabled(true);
              btn.setButtonText("กำลังดึงโฟลเดอร์...");
              try {
                const remoteFolders = await this.plugin.syncEngine.fetchAvailableRemoteFolders();
                this.cachedRemoteFolders = remoteFolders;
                new Notice(`ดึงรายชื่อโฟลเดอร์จาก Google Drive สำเร็จ (${remoteFolders.length} โฟลเดอร์)`);
                this.display();
              } catch (err: any) {
                new Notice(`ดึงรายชื่อโฟลเดอร์ไม่สำเร็จ: ${err?.message || err}`);
                btn.setDisabled(false);
                btn.setButtonText("☁️ ดึงรายชื่อโฟลเดอร์จาก Google Drive");
              }
            })
        )
        .addButton((btn) =>
          btn.setButtonText("🔲 ล้างที่เลือกทั้งหมด").onClick(async () => {
            this.plugin.settings.selectedFolders = [];
            await this.plugin.saveSettings();
            this.display();
          })
        )
        .addButton((btn) =>
          btn
            .setButtonText("🧹 ลบไฟล์ในเครื่องของโฟลเดอร์ที่ไม่ได้เลือก (คืนพื้นที่มือถือ)")
            .setWarning()
            .onClick(async () => {
              const removed = await this.plugin.syncEngine.cleanUnselectedLocalFiles();
              new Notice(
                `คืนพื้นที่เรียบร้อย! ย้ายไฟล์นอกโฟลเดอร์ที่เลือกจำนวน ${removed} ไฟล์ลงถังขยะในเครื่องแล้ว (ไฟล์บน Google Drive ยังอยู่ครบ 100%)`,
                7000
              );
            })
        );

      // Gather all local folders (depth 1 & 2) + cached remote folders + already selected folders
      const folderSet = new Set<string>();
      for (const f of this.app.vault.getAllLoadedFiles()) {
        if (f instanceof TFolder && f.path && f.path !== "/") {
          const clean = f.path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
          if (clean.startsWith(".")) continue;
          const depth = clean.split("/").length;
          if (depth <= 2) {
            folderSet.add(clean);
          }
        }
      }
      for (const rf of this.cachedRemoteFolders) {
        if (rf && !rf.startsWith(".")) folderSet.add(rf);
      }
      for (const sf of this.plugin.settings.selectedFolders) {
        if (sf) folderSet.add(sf);
      }

      const allFolders = Array.from(folderSet).sort((a, b) => a.localeCompare(b));

      const checklistEl = containerEl.createDiv({ cls: "gdrive-folder-checklist" });
      if (allFolders.length === 0) {
        checklistEl.createDiv({
          text: "ยังไม่มีโฟลเดอร์ในเครื่อง กดปุ่ม '☁️ ดึงรายชื่อโฟลเดอร์จาก Google Drive' ด้านบนเพื่อแสดงโฟลเดอร์ทั้งหมดบน Drive ครับ",
          attr: { style: "color: var(--text-muted); padding: 8px;" },
        });
      } else {
        for (const folderPath of allFolders) {
          const isSubfolder = folderPath.includes("/");
          const row = checklistEl.createEl("label", {
            cls: `gdrive-folder-row ${isSubfolder ? "is-subfolder" : ""}`,
          });

          const checkbox = row.createEl("input", { type: "checkbox" });
          checkbox.checked = this.plugin.settings.selectedFolders.includes(folderPath);

          row.createSpan({
            text: isSubfolder ? `↳ 📂 ${folderPath}` : `📁 ${folderPath}`,
          });

          checkbox.addEventListener("change", async () => {
            const set = new Set(this.plugin.settings.selectedFolders);
            if (checkbox.checked) {
              set.add(folderPath);
            } else {
              set.delete(folderPath);
            }
            this.plugin.settings.selectedFolders = Array.from(set).sort();
            await this.plugin.saveSettings();
          });
        }
      }

      // Manual folder addition input
      new Setting(containerEl)
        .setClass("gdrive-stacked-setting")
        .setName("พิมพ์เพิ่มชื่อโฟลเดอร์ด้วยตัวเอง (Optional)")
        .setDesc("เช่น Year5 หรือ Pharmacy Book/IDT แล้วกดปุ่ม '+ เพิ่มโฟลเดอร์'")
        .addText((text) => {
          text.setPlaceholder("เช่น Year5");
          text.inputEl.id = "gdrive-manual-folder-input";
        })
        .addButton((btn) =>
          btn.setButtonText("+ เพิ่มโฟลเดอร์").onClick(async () => {
            const inputEl = containerEl.querySelector("#gdrive-manual-folder-input") as HTMLInputElement | null;
            const raw = inputEl?.value?.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
            if (!raw) {
              new Notice("กรุณาพิมพ์ชื่อโฟลเดอร์ก่อนกดเพิ่มครับ");
              return;
            }
            if (!this.plugin.settings.selectedFolders.includes(raw)) {
              this.plugin.settings.selectedFolders.push(raw);
              this.plugin.settings.selectedFolders.sort();
              await this.plugin.saveSettings();
            }
            this.display();
          })
        );
    }

    // Section 3: Two-Way Sync Rules & Automation
    containerEl.createEl("h3", { text: "3. ทิศทาง & รูปแบบการซิงก์ & การแจ้งเตือน (Sync & Notifications)" });

    new Setting(containerEl)
      .setClass("gdrive-stacked-setting")
      .setName("ทิศทางการซิงก์ปกติของอุปกรณ์นี้ (Sync Direction Mode)")
      .setDesc(
        "• ซิงก์ 2 ทาง: อัปเดตทั้งขึ้นและลงอัตโนมัติ (ค่าเริ่มต้น)\n" +
          "• ยึดเครื่องนี้เป็นหลัก (Local -> Drive): เหมาะกับคอมหลัก หลังจัดระเบียบ/ลบโฟลเดอร์เก่า ไม่ดึงของเก่าจาก Drive กลับมา\n" +
          "• ยึด Drive เป็นหลัก (Drive -> Local): เหมาะกับมือถือ/iPad ที่ไม่ได้เปิดนาน ให้โหลดของใหม่จาก Drive มาทับของเก่าในเครื่อง"
      )
      .addDropdown((drop) =>
        drop
          .addOption("two-way", "🔄 ซิงก์ 2 ทางอัตโนมัติ (Two-Way Sync — แนะนำ)")
          .addOption("push-mirror", "⬆️ ยึดเครื่องนี้เป็นหลัก (Push Local -> Drive เท่านั้น)")
          .addOption("pull-mirror", "⬇️ ยึด Google Drive เป็นหลัก (Pull Drive -> Local เท่านั้น)")
          .setValue(this.plugin.settings.syncDirectionMode || "two-way")
          .onChange(async (value) => {
            this.plugin.settings.syncDirectionMode = value as SyncDirectionMode;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setClass("gdrive-stacked-setting")
      .setName("ซิงก์แบบยึดฝั่งเดียวเฉพาะรอบนี้ (One-Time Mirror Sync)")
      .setDesc("ใช้กดซิงก์แบบกำหนดทิศทางเฉพาะรอบนี้ 1 ครั้ง โดยไม่เปลี่ยนโหมดปกติที่ตั้งไว้ด้านบน")
      .addButton((btn) =>
        btn
          .setButtonText("⬆️ รอบนี้ยึดเครื่องนี้เป็นหลัก (Local -> Drive)")
          .onClick(async () => {
            await this.plugin.triggerSync(true, "push-mirror");
            this.display();
          })
      )
      .addButton((btn) =>
        btn
          .setButtonText("⬇️ รอบนี้ยึด Drive เป็นหลัก (Drive -> Local)")
          .onClick(async () => {
            await this.plugin.triggerSync(true, "pull-mirror");
            this.display();
          })
      );

    new Setting(containerEl)
      .setClass("gdrive-stacked-setting")
      .setName("เมื่อไฟล์ถูกแก้ชนกันทั้ง 2 ฝั่ง (Conflict Resolution)")
      .setDesc("กำหนดวิธีจัดการเมื่อไฟล์เดียวกันถูกแก้ไขทั้งในเครื่องและบน Google Drive พร้อมกัน")
      .addDropdown((drop) =>
        drop
          .addOption("keep-both", "เก็บไว้ทั้งคู่ — สร้างไฟล์ .conflict แยกไว้ (แนะนำ)")
          .addOption("prefer-newer", "ยึดไฟล์ที่มีเวลาแก้ไขล่าสุด (Newer Wins)")
          .addOption("prefer-local", "ยึดไฟล์ในเครื่องเป็นหลักเสมอ (Local Wins)")
          .addOption("prefer-remote", "ยึดไฟล์บน Google Drive เป็นหลักเสมอ (Remote Wins)")
          .setValue(this.plugin.settings.conflictStrategy)
          .onChange(async (value) => {
            this.plugin.settings.conflictStrategy = value as ConflictStrategy;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("ซิงก์การลบไฟล์ (Sync Deletions)")
      .setDesc("เมื่อลบไฟล์ในฝั่งหนึ่ง ให้ย้ายไฟล์อีกฝั่งลงถังขยะ (Trash) อัตโนมัติ (สามารถกู้คืนจากถังขยะได้)")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.syncDeletions).onChange(async (value) => {
          this.plugin.settings.syncDeletions = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("ซิงก์อัตโนมัติตามช่วงเวลา (Auto-Sync Interval)")
      .setDesc("ตั้งเวลาให้ซิงก์อัตโนมัติเบื้องหลัง (0 = ปิดการซิงก์ตามเวลา)")
      .addDropdown((drop) =>
        drop
          .addOption("0", "ปิด (ซิงก์เมื่อกดปุ่มหรือใช้คำสั่ง)")
          .addOption("5", "ทุก 5 นาที")
          .addOption("10", "ทุก 10 นาที")
          .addOption("15", "ทุก 15 นาที")
          .addOption("30", "ทุก 30 นาที")
          .addOption("60", "ทุก 1 ชั่วโมง")
          .setValue(String(this.plugin.settings.autoSyncIntervalMinutes))
          .onChange(async (value) => {
            this.plugin.settings.autoSyncIntervalMinutes = Number(value);
            await this.plugin.saveSettings();
            this.plugin.configureAutoSyncTimer();
          })
      );

    new Setting(containerEl)
      .setName("ซิงก์อัตโนมัติเมื่อเปิด Obsidian (Sync on Startup)")
      .setDesc("รัน Two-Way Sync ทันทีหลังเปิดโปรแกรม Obsidian 3 วินาที")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.syncOnStartup).onChange(async (value) => {
          this.plugin.settings.syncOnStartup = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("แจ้งเตือนเมื่อ Auto-Sync ทำงานเสร็จ (Notify on Auto-Sync)")
      .setDesc("เด้งแจ้งเตือนสรุปผลการซิงก์ทุกครั้งเมื่อระบบซิงก์อัตโนมัติทำงานเสร็จสิ้น")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.notifyOnAutoSync).onChange(async (value) => {
          this.plugin.settings.notifyOnAutoSync = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("แสดงหลอดความคืบหน้ามุมจอขณะซิงก์ (Live Progress Bar Notice)")
      .setDesc("แสดงหลอดเปอร์เซ็นต์และชื่อไฟล์ที่กำลังซิงก์ที่มุมจอแบบเรียลไทม์ทั้งตอนกดซิงก์เองและ Auto-Sync")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.showLiveProgressNotice).onChange(async (value) => {
          this.plugin.settings.showLiveProgressNotice = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setClass("gdrive-stacked-setting")
      .setName("รายการไฟล์/โฟลเดอร์ที่ยกเว้นไม่ซิงก์ (Ignore Patterns)")
      .setDesc("ใส่ 1 รูปแบบต่อบรรทัด รองรับ Glob เช่น .git/**, .trash/**, node_modules/**")
      .addTextArea((area) => {
        area.inputEl.rows = 6;
        area.inputEl.style.fontFamily = "var(--font-monospace)";
        area
          .setValue(this.plugin.settings.ignorePatterns.join("\n"))
          .onChange(async (value) => {
            this.plugin.settings.ignorePatterns = value
              .split("\n")
              .map((s) => s.trim())
              .filter((s) => s.length > 0);
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("รีเซ็ตประวัติสถานะการซิงก์ (Reset Sync State Cache)")
      .setDesc("ล้างแคชการเปรียบเทียบไฟล์ (ไฟล์ในเครื่องและบน Drive จะไม่ถูกลบ แต่รอบถัดไปจะตรวจสอบไฟล์ใหม่ทั้งหมด)")
      .addButton((btn) =>
        btn
          .setButtonText("ล้าง Sync State Cache")
          .setWarning()
          .onClick(async () => {
            this.plugin.settings.syncState = {};
            this.plugin.settings.rootFolderIdCache = "";
            await this.plugin.saveSettings();
            new Notice("ล้างประวัติ Sync State เรียบร้อยแล้ว");
            this.display();
          })
      );

    // Section 4: Cross-Platform Shared Cloud Sync History (Desktop + Mobile)
    containerEl.createEl("h3", {
      text: "4. ประวัติการซิงก์ร่วมกันทุกแพลตฟอร์ม (Shared Cloud History — Desktop & Mobile)",
    });

    const historyEntries = shared?.history || [];
    if (historyEntries.length === 0) {
      const emptyCard = containerEl.createDiv({ cls: "gdrive-help-card" });
      emptyCard.textContent =
        "ยังไม่มีประวัติการซิงก์ร่วมกันบน Cloud สำหรับ Vault นี้ เมื่อซิงก์เสร็จ 1 ครั้ง ประวัติจากทั้งคอมและมือถือจะซิงก์มาแสดงร่วมกันที่นี่อัตโนมัติครับ";
    } else {
      const histList = containerEl.createDiv({ cls: "gdrive-history-list" });
      for (const item of historyEntries) {
        const card = histList.createDiv({ cls: "gdrive-history-item" });
        const top = card.createDiv({ cls: "gdrive-history-item-top" });

        const platformIcon = item.platform === "mobile" ? "📱" : "💻";
        const statusIcon =
          item.status === "aborted" ? "⏹️ หยุดพัก" : item.status === "error" ? "⚠️ มีข้อผิดพลาดบางไฟล์" : "✅ สำเร็จ";

        top.createSpan({
          text: `${platformIcon} ${item.deviceName} — ${statusIcon}`,
        });
        top.createSpan({
          text: formatFullDateTimeThai(item.timestamp),
          attr: { style: "font-weight: 500; color: var(--text-muted);" },
        });

        card.createDiv({
          cls: "gdrive-history-item-stats",
          text:
            `⬆️ อัปโหลด: ${item.uploaded} | ⬇️ ดาวน์โหลด: ${item.downloaded} | ` +
            `🗑️ ลบ(เครื่อง/Drive): ${item.deletedLocal}/${item.deletedRemote} | ` +
            `⚠️ ชนกัน: ${item.conflicts} | ⏭️ ตรงกันแล้ว: ${item.skipped} ไฟล์`,
        });

        if (item.changedFiles && item.changedFiles.length > 0) {
          const details = card.createEl("details", { cls: "gdrive-history-files" });
          details.createEl("summary", {
            text: `ดูรายชื่อไฟล์ที่มีการเปลี่ยนแปลง (${item.changedFiles.length} รายการ)`,
            attr: { style: "cursor: pointer; user-select: none;" },
          });
          const filePre = details.createDiv({
            attr: { style: "margin-top: 4px; white-space: pre-wrap;" },
          });
          filePre.textContent = item.changedFiles.join("\n");
        }
      }
    }

    // Section 5: Detailed Local Session Log
    if (this.plugin.lastSyncLogs.length > 0) {
      containerEl.createEl("h3", { text: "5. บันทึกการทำงานละเอียดของรอบล่าสุดบนเครื่องนี้ (Local Debug Log)" });
      const logBox = containerEl.createDiv({ cls: "gdrive-log-box" });
      logBox.textContent = this.plugin.lastSyncLogs.join("\n");
    }
  }
}
