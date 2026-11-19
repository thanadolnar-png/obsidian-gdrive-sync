import fs from "fs";
import path from "path";
import os from "os";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PLUGIN_ID = "obsidian-gdrive-sync";
const FILES_TO_COPY = ["main.js", "manifest.json", "styles.css"];

const appData =
  process.env.APPDATA ||
  (process.platform === "darwin"
    ? path.join(os.homedir(), "Library", "Application Support")
    : path.join(os.homedir(), ".config"));

const obsidianJsonPath = path.join(appData, "obsidian", "obsidian.json");

if (!fs.existsSync(obsidianJsonPath)) {
  console.error(`❌ ไม่พบไฟล์ obsidian.json ที่: ${obsidianJsonPath}`);
  process.exit(1);
}

const obsConfig = JSON.parse(fs.readFileSync(obsidianJsonPath, "utf8"));
const vaults = obsConfig.vaults || {};

let count = 0;

for (const [id, info] of Object.entries(vaults)) {
  const vaultPath = info?.path;
  if (!vaultPath || !fs.existsSync(vaultPath)) {
    console.warn(`⚠️ ข้าม Vault ที่ไม่พบโฟลเดอร์: ${vaultPath}`);
    continue;
  }

  const obsidianDir = path.join(vaultPath, ".obsidian");
  const targetPluginDir = path.join(obsidianDir, "plugins", PLUGIN_ID);
  fs.mkdirSync(targetPluginDir, { recursive: true });

  // Copy compiled files if not copying onto itself
  if (path.resolve(targetPluginDir) !== path.resolve(__dirname)) {
    for (const file of FILES_TO_COPY) {
      const src = path.join(__dirname, file);
      const dst = path.join(targetPluginDir, file);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, dst);
      }
    }
  }

  // Ensure community-plugins.json includes our plugin
  const communityPluginsPath = path.join(obsidianDir, "community-plugins.json");
  let list = [];
  if (fs.existsSync(communityPluginsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(communityPluginsPath, "utf8"));
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = [];
    }
  }
  if (!list.includes(PLUGIN_ID)) {
    list.push(PLUGIN_ID);
    fs.writeFileSync(communityPluginsPath, JSON.stringify(list, null, 2), "utf8");
  }

  count++;
  console.log(`✅ ติดตั้งและเปิดใช้งานปลั๊กอินใน Vault: ${vaultPath}`);
}

console.log(`\n🎉 ติดตั้ง "${PLUGIN_ID}" ลงใน ${count} Vaults เรียบร้อยแล้ว!`);
