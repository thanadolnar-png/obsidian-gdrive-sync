import { Notice, Platform, requestUrl } from "obsidian";
import { GDriveSyncSettings } from "./types";

const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_ENDPOINT = "https://www.googleapis.com/oauth2/v2/userinfo";
const LOOPBACK_PORT = 53682;
export const LOOPBACK_REDIRECT_URI = `http://127.0.0.1:${LOOPBACK_PORT}/callback`;

const SCOPES = [
  "https://www.googleapis.com/auth/drive",
  "https://www.googleapis.com/auth/userinfo.email",
].join(" ");

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function ensurePersonalPasskey(settings: GDriveSyncSettings): string {
  if (!settings.appsScriptPasskey || settings.appsScriptPasskey.trim().length < 8) {
    const bytes = new Uint8Array(18);
    window.crypto.getRandomValues(bytes);
    settings.appsScriptPasskey = "obs_" + base64UrlEncode(bytes);
  }
  return settings.appsScriptPasskey;
}

export function generatePersonalAppsScriptCode(passkey: string): string {
  return `/**
 * ============================================================================
 * Obsidian Personal Google Drive Bridge (ไม่ต้องใช้ Google Cloud Console)
 * ============================================================================
 * วิธีติดตั้ง (ทำครั้งเดียว 1 นาที):
 * 1. ลบโค้ดเดิมในไฟล์ Code.gs แล้ววางโค้ดนี้ทั้งหมดลงไป กด Ctrl+S (บันทึก)
 * 2. กดปุ่ม "การทำให้ใช้งานได้ (Deploy)" มุมขวาบน > "การทำให้ใช้งานได้รายการใหม่ (New deployment)"
 * 3. คลิกไอคอนรูปเฟือง ⚙️ ข้างคำว่าเลือกประเภท > เลือก "เว็บแอป (Web app)"
 * 4. ตั้งค่าดังนี้:
 *    - ดำเนินการในฐานะ (Execute as): "ฉัน (Me)"
 *    - ผู้ที่มีสิทธิ์เข้าถึง (Who has access): "ทุกคน (Anyone)"
 * 5. กดปุ่ม "ทำให้ใช้งานได้ (Deploy)" > กด "ให้สิทธิ์เข้าถึง (Authorize access)"
 *    (หากขึ้นหน้าต่าง Google hasn't verified this app ให้กด Advanced > Go to ... (unsafe) > Allow)
 * 6. คัดลอก "URL ของเว็บแอป (Web app URL)" ที่ลงท้ายด้วย /exec ไปวางใน Obsidian!
 */

const SECRET_PASSKEY = "${passkey}";

function doGet(e) {
  const key = (e && e.parameter && e.parameter.passkey) ? e.parameter.passkey : "";
  if (key !== SECRET_PASSKEY) {
    return ContentService.createTextOutput(JSON.stringify({
      ok: false,
      error: "รหัสผ่าน Passkey ไม่ตรงกับในโปรแกรม Obsidian"
    })).setMimeType(ContentService.MimeType.JSON);
  }

  // เรียก DriveApp เพื่อให้สคริปต์ใช้สิทธิ์ Google Drive ส่วนตัวของคุณ
  const root = DriveApp.getRootFolder();
  const email = Session.getActiveUser().getEmail() || Session.getEffectiveUser().getEmail() || "Personal Google Drive";
  const token = ScriptApp.getOAuthToken();

  return ContentService.createTextOutput(JSON.stringify({
    ok: true,
    access_token: token,
    email: email,
    rootName: root.getName(),
    expires_in: 3300
  })).setMimeType(ContentService.MimeType.JSON);
}

// ฟังก์ชันบังคับให้ Google Apps Script ขอสิทธิ์อ่าน-เขียนไฟล์บน Google Drive ส่วนตัวแบบเต็ม (ห้ามลบ)
function _declareFullPersonalDrivePermissions() {
  DriveApp.getRootFolder();
  DriveApp.createFolder("ObsidianVaults");
  DriveApp.createFile("temp.md", "");
  Session.getActiveUser().getEmail();
}
`;
}

export function normalizeAppsScriptUrl(url: string): string {
  return url
    .trim()
    .replace(/https:\/\/script\.google\.com\/macros\/u\/\d+\/s\//i, "https://script.google.com/macros/s/");
}

export async function fetchTokenFromPersonalScript(
  settings: GDriveSyncSettings,
  saveSettings: () => Promise<void>
): Promise<string> {
  const rawUrl = normalizeAppsScriptUrl(settings.appsScriptUrl);
  if (rawUrl !== settings.appsScriptUrl) {
    settings.appsScriptUrl = rawUrl;
  }
  if (!rawUrl) {
    throw new Error("กรุณาวาง Web App URL ที่ได้จาก Google Apps Script ก่อนครับ");
  }
  if (!rawUrl.startsWith("https://script.google.com/")) {
    throw new Error("รูปแบบ URL ไม่ถูกต้อง (ต้องขึ้นต้นด้วย https://script.google.com/... และลงท้ายด้วย /exec)");
  }
  if (rawUrl.endsWith("/dev")) {
    throw new Error("คุณวางลิงก์ทดสอบ (/dev) กรุณาใช้ลิงก์ Web app URL ที่ลงท้ายด้วย /exec จากหน้า Deploy ครับ");
  }

  const separator = rawUrl.includes("?") ? "&" : "?";
  const fullUrl = `${rawUrl}${separator}passkey=${encodeURIComponent(settings.appsScriptPasskey.trim())}`;

  const response = await requestUrl({
    url: fullUrl,
    method: "GET",
    throw: false,
  });

  if (response.status !== 200) {
    throw new Error(`เรียก Web App ไม่สำเร็จ (HTTP ${response.status}) ตรวจสอบว่าตั้งค่า 'Who has access: Anyone' แล้ว`);
  }

  let data: any;
  try {
    data = response.json ?? JSON.parse(response.text);
  } catch {
    throw new Error(
      "Web App ไม่ได้ส่งค่ากลับเป็น JSON (กรุณาตรวจสอบว่าเลือก 'Who has access: Anyone / ทุกคน' ตอนกด Deploy แล้ว)"
    );
  }

  if (!data || !data.ok || !data.access_token) {
    throw new Error(data?.error || "ไม่ได้รับ Access Token จาก Google Apps Script");
  }

  settings.accessToken = data.access_token;
  settings.tokenExpiresAt = Date.now() + Number(data.expires_in || 3000) * 1000;
  if (data.email) {
    settings.connectedEmail = data.email;
  }
  await saveSettings();
  return settings.accessToken;
}

export async function generatePKCE(): Promise<{ verifier: string; challenge: string }> {
  const randomBytes = new Uint8Array(32);
  window.crypto.getRandomValues(randomBytes);
  const verifier = base64UrlEncode(randomBytes);

  const encoder = new TextEncoder();
  const data = encoder.encode(verifier);
  const digest = await window.crypto.subtle.digest("SHA-256", data);
  const challenge = base64UrlEncode(new Uint8Array(digest));

  return { verifier, challenge };
}

export function buildAuthUrl(clientId: string, codeChallenge: string, redirectUri = LOOPBACK_REDIRECT_URI): string {
  const params = new URLSearchParams({
    client_id: clientId.trim(),
    redirect_uri: redirectUri,
    response_type: "code",
    scope: SCOPES,
    access_type: "offline",
    prompt: "consent",
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });
  return `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`;
}

export function extractCodeFromInput(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";

  if (trimmed.startsWith("http://") || trimmed.startsWith("https://") || trimmed.includes("code=")) {
    try {
      const url = new URL(trimmed.startsWith("http") ? trimmed : `http://localhost/?${trimmed}`);
      const codeParam = url.searchParams.get("code");
      if (codeParam) return codeParam;
    } catch {
      const match = trimmed.match(/[?&]code=([^&]+)/);
      if (match && match[1]) {
        return decodeURIComponent(match[1]);
      }
    }
  }
  return trimmed;
}

export async function exchangeCodeForTokens(
  settings: GDriveSyncSettings,
  rawCodeOrUrl: string,
  codeVerifier: string,
  redirectUri = LOOPBACK_REDIRECT_URI
): Promise<void> {
  const code = extractCodeFromInput(rawCodeOrUrl);
  if (!code) {
    throw new Error("ไม่พบ Authorization Code ในข้อความที่ระบุ");
  }

  const body = new URLSearchParams({
    code,
    client_id: settings.clientId.trim(),
    client_secret: settings.clientSecret.trim(),
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
    code_verifier: codeVerifier,
  });

  const response = await requestUrl({
    url: GOOGLE_TOKEN_ENDPOINT,
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
    throw: false,
  });

  if (response.status !== 200) {
    const errMsg = response.json?.error_description || response.json?.error || response.text;
    throw new Error(`แลก Token ไม่สำเร็จ (${response.status}): ${errMsg}`);
  }

  const data = response.json;
  settings.accessToken = data.access_token;
  if (data.refresh_token) {
    settings.refreshToken = data.refresh_token;
  }
  settings.tokenExpiresAt = Date.now() + (Number(data.expires_in || 3600) - 60) * 1000;

  try {
    const userRes = await requestUrl({
      url: GOOGLE_USERINFO_ENDPOINT,
      method: "GET",
      headers: {
        Authorization: `Bearer ${settings.accessToken}`,
      },
      throw: false,
    });
    if (userRes.status === 200 && userRes.json?.email) {
      settings.connectedEmail = userRes.json.email;
    }
  } catch {
    // Non-fatal
  }
}

export async function getValidAccessToken(
  settings: GDriveSyncSettings,
  saveSettings: () => Promise<void>
): Promise<string> {
  if (settings.accessToken && Date.now() < settings.tokenExpiresAt) {
    return settings.accessToken;
  }

  if (settings.authMode === "personal-script") {
    return await fetchTokenFromPersonalScript(settings, saveSettings);
  }

  if (!settings.refreshToken && !settings.accessToken) {
    throw new Error("ยังไม่ได้เชื่อมต่อบัญชี Google Drive กรุณาไปที่ตั้งค่าปลั๊กอินเพื่อเชื่อมต่อ");
  }

  if (!settings.refreshToken) {
    throw new Error("เซสชันหมดอายุและไม่พบ Refresh Token กรุณากดเชื่อมต่อ Google Drive ใหม่อีกครั้ง");
  }

  const body = new URLSearchParams({
    client_id: settings.clientId.trim(),
    client_secret: settings.clientSecret.trim(),
    refresh_token: settings.refreshToken.trim(),
    grant_type: "refresh_token",
  });

  const response = await requestUrl({
    url: GOOGLE_TOKEN_ENDPOINT,
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
    throw: false,
  });

  if (response.status !== 200) {
    const errMsg = response.json?.error_description || response.json?.error || response.text;
    throw new Error(`ต่ออายุ Access Token ไม่สำเร็จ (${response.status}): ${errMsg}`);
  }

  const data = response.json;
  settings.accessToken = data.access_token;
  settings.tokenExpiresAt = Date.now() + (Number(data.expires_in || 3600) - 60) * 1000;
  await saveSettings();

  return settings.accessToken;
}

export async function startDesktopLoopbackAuth(
  settings: GDriveSyncSettings,
  saveSettings: () => Promise<void>,
  onSuccess: () => void
): Promise<{ authUrl: string; verifier: string; serverStarted: boolean }> {
  const { verifier, challenge } = await generatePKCE();
  const authUrl = buildAuthUrl(settings.clientId, challenge, LOOPBACK_REDIRECT_URI);

  const req = (window as unknown as { require?: (mod: string) => any }).require;
  if (!Platform.isDesktopApp || !req) {
    window.open(authUrl, "_blank");
    return { authUrl, verifier, serverStarted: false };
  }

  try {
    const http = req("http");
    const server = http.createServer(async (request: any, response: any) => {
      try {
        const reqUrl = new URL(request.url || "/", `http://127.0.0.1:${LOOPBACK_PORT}`);
        if (reqUrl.pathname !== "/callback") {
          response.writeHead(404);
          response.end("Not found");
          return;
        }

        const code = reqUrl.searchParams.get("code");
        const error = reqUrl.searchParams.get("error");

        if (error || !code) {
          response.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          response.end(`<h2>เชื่อมต่อไม่สำเร็จ: ${error || "ไม่พบ code"}</h2><p>คุณสามารถปิดหน้าต่างนี้ได้</p>`);
          server.close();
          return;
        }

        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        response.end(`
          <!DOCTYPE html>
          <html>
          <head><meta charset="utf-8"><title>Obsidian Google Drive Sync</title></head>
          <body style="font-family: system-ui, sans-serif; text-align: center; padding: 60px; background: #0f172a; color: #f8fafc;">
            <div style="max-width: 460px; margin: 0 auto; background: #1e293b; padding: 32px; border-radius: 12px; border: 1px solid #334155;">
              <h2 style="color: #22c55e; margin-top: 0;">เชื่อมต่อ Google Drive สำเร็จ!</h2>
              <p>ปลั๊กอิน Obsidian ได้รับสิทธิ์เรียบร้อยแล้ว คุณสามารถปิดแท็บนี้และกลับไปที่โปรแกรม Obsidian ได้เลยครับ</p>
            </div>
          </body>
          </html>
        `);

        server.close();

        await exchangeCodeForTokens(settings, code, verifier, LOOPBACK_REDIRECT_URI);
        await saveSettings();
        new Notice(`เชื่อมต่อ Google Drive สำเร็จ (${settings.connectedEmail || "Connected"})`);
        onSuccess();
      } catch (err: any) {
        new Notice(`เกิดข้อผิดพลาดในการยืนยันตัวตน: ${err?.message || err}`);
        try {
          server.close();
        } catch {
          // ignore
        }
      }
    });

    server.on("error", () => {
      // Port busy
    });

    server.listen(LOOPBACK_PORT, "127.0.0.1");

    setTimeout(() => {
      try {
        server.close();
      } catch {
        // ignore
      }
    }, 180_000);

    window.open(authUrl, "_blank");
    return { authUrl, verifier, serverStarted: true };
  } catch {
    window.open(authUrl, "_blank");
    return { authUrl, verifier, serverStarted: false };
  }
}

export function exportAuthBundle(settings: GDriveSyncSettings): string {
  const payload = {
    authMode: settings.authMode,
    appsScriptUrl: settings.appsScriptUrl,
    appsScriptPasskey: settings.appsScriptPasskey,
    clientId: settings.clientId,
    clientSecret: settings.clientSecret,
    refreshToken: settings.refreshToken,
    connectedEmail: settings.connectedEmail,
    remoteRootFolder: settings.remoteRootFolder,
  };
  return btoa(encodeURIComponent(JSON.stringify(payload)));
}

export function importAuthBundle(settings: GDriveSyncSettings, bundleString: string): void {
  const decoded = JSON.parse(decodeURIComponent(atob(bundleString.trim())));
  if (decoded.authMode) {
    settings.authMode = decoded.authMode;
  }
  if (decoded.appsScriptUrl) {
    settings.appsScriptUrl = decoded.appsScriptUrl;
    settings.appsScriptPasskey = decoded.appsScriptPasskey || settings.appsScriptPasskey;
  }
  if (decoded.clientId) settings.clientId = decoded.clientId;
  if (decoded.clientSecret) settings.clientSecret = decoded.clientSecret;
  if (decoded.refreshToken) settings.refreshToken = decoded.refreshToken;
  settings.accessToken = "";
  settings.tokenExpiresAt = 0;
  if (decoded.connectedEmail) settings.connectedEmail = decoded.connectedEmail;
  if (decoded.remoteRootFolder) settings.remoteRootFolder = decoded.remoteRootFolder;
}
