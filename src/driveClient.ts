import { requestUrl } from "obsidian";
import { DriveItem, RemoteFileEntry, SHARED_HISTORY_FILENAME, SharedSyncMetadata } from "./types";

const DRIVE_FILES_API = "https://www.googleapis.com/drive/v3/files";
const DRIVE_UPLOAD_API = "https://www.googleapis.com/upload/drive/v3/files";
export const FOLDER_MIME = "application/vnd.google-apps.folder";

function escapeDriveQueryString(str: string): string {
  return str.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

export class GoogleDriveClient {
  private getToken: () => Promise<string>;
  private folderIdByPath = new Map<string, string>();

  constructor(getToken: () => Promise<string>) {
    this.getToken = getToken;
  }

  public clearCache(): void {
    this.folderIdByPath.clear();
  }

  private async authHeaders(extra: Record<string, string> = {}): Promise<Record<string, string>> {
    const token = await this.getToken();
    return {
      Authorization: `Bearer ${token}`,
      ...extra,
    };
  }

  public async findOrCreateFolder(name: string, parentId = "root"): Promise<string> {
    const escapedName = escapeDriveQueryString(name);
    const q = `name = '${escapedName}' and '${parentId}' in parents and mimeType = '${FOLDER_MIME}' and trashed = false`;
    const params = new URLSearchParams({
      q,
      fields: "files(id, name)",
      pageSize: "10",
      spaces: "drive",
    });

    const listRes = await requestUrl({
      url: `${DRIVE_FILES_API}?${params.toString()}`,
      method: "GET",
      headers: await this.authHeaders(),
      throw: false,
    });

    if (listRes.status !== 200) {
      throw new Error(`ค้นหาโฟลเดอร์ '${name}' บน Drive ไม่สำเร็จ (${listRes.status}): ${listRes.text}`);
    }

    const existing: DriveItem[] = listRes.json?.files || [];
    if (existing.length > 0) {
      return existing[0].id;
    }

    // Create new folder
    const createRes = await requestUrl({
      url: `${DRIVE_FILES_API}?fields=id,name`,
      method: "POST",
      headers: await this.authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        name,
        mimeType: FOLDER_MIME,
        parents: [parentId],
      }),
      throw: false,
    });

    if (createRes.status !== 200) {
      throw new Error(`สร้างโฟลเดอร์ '${name}' บน Drive ไม่สำเร็จ (${createRes.status}): ${createRes.text}`);
    }

    return createRes.json.id;
  }

  public async ensureVaultRootFolder(remoteRootFolder: string, vaultFolderName: string): Promise<string> {
    const cleanRoot = remoteRootFolder.trim().replace(/^\/+|\/+$/g, "") || "ObsidianVaults";
    const cleanVault = vaultFolderName.trim().replace(/^\/+|\/+$/g, "") || "DefaultVault";

    const topId = await this.findOrCreateFolder(cleanRoot, "root");
    const vaultId = await this.findOrCreateFolder(cleanVault, topId);
    this.folderIdByPath.set("", vaultId);
    return vaultId;
  }

  public async ensureSubfolderPath(vaultRootId: string, relativeFolderPath: string): Promise<string> {
    const normalized = relativeFolderPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!normalized) return vaultRootId;

    const cached = this.folderIdByPath.get(normalized);
    if (cached) return cached;

    const parts = normalized.split("/");
    let currentParentId = vaultRootId;
    let builtPath = "";

    for (const part of parts) {
      builtPath = builtPath ? `${builtPath}/${part}` : part;
      const hit = this.folderIdByPath.get(builtPath);
      if (hit) {
        currentParentId = hit;
      } else {
        currentParentId = await this.findOrCreateFolder(part, currentParentId);
        this.folderIdByPath.set(builtPath, currentParentId);
      }
    }

    return currentParentId;
  }

  private async listChildren(folderId: string): Promise<DriveItem[]> {
    const results: DriveItem[] = [];
    let pageToken = "";

    do {
      const q = `'${folderId}' in parents and trashed = false`;
      const params = new URLSearchParams({
        q,
        fields: "nextPageToken, files(id, name, mimeType, md5Checksum, modifiedTime, size)",
        pageSize: "1000",
        spaces: "drive",
      });
      if (pageToken) {
        params.set("pageToken", pageToken);
      }

      const res = await requestUrl({
        url: `${DRIVE_FILES_API}?${params.toString()}`,
        method: "GET",
        headers: await this.authHeaders(),
        throw: false,
      });

      if (res.status !== 200) {
        throw new Error(`ดึงรายการไฟล์จาก Drive ไม่สำเร็จ (${res.status}): ${res.text}`);
      }

      const files: DriveItem[] = res.json?.files || [];
      results.push(...files);
      pageToken = res.json?.nextPageToken || "";
    } while (pageToken);

    return results;
  }

  public async listRemoteFolders(vaultRootId: string, maxDepth = 2): Promise<string[]> {
    const folders: string[] = [];

    const walkFolders = async (folderId: string, prefix: string, depth: number): Promise<void> => {
      if (depth > maxDepth) return;
      const children = await this.listChildren(folderId);
      const subTasks: Promise<void>[] = [];

      for (const item of children) {
        if (item.mimeType === FOLDER_MIME) {
          const relPath = prefix ? `${prefix}/${item.name}` : item.name;
          folders.push(relPath);
          if (depth < maxDepth) {
            subTasks.push(walkFolders(item.id, relPath, depth + 1));
          }
        }
      }

      const BATCH_SIZE = 4;
      for (let i = 0; i < subTasks.length; i += BATCH_SIZE) {
        await Promise.all(subTasks.slice(i, i + BATCH_SIZE));
      }
    };

    await walkFolders(vaultRootId, "", 1);
    return folders.sort();
  }

  public async listAllRemoteFiles(
    vaultRootId: string,
    onScanProgress?: (filesFound: number, currentFolder: string) => void,
    shouldTraverseFolder?: (folderRelPath: string) => boolean
  ): Promise<Map<string, RemoteFileEntry>> {
    this.folderIdByPath.set("", vaultRootId);
    const fileMap = new Map<string, RemoteFileEntry>();

    const walk = async (folderId: string, prefix: string): Promise<void> => {
      onScanProgress?.(fileMap.size, prefix || "/");
      const children = await this.listChildren(folderId);
      const subfolderPromises: Promise<void>[] = [];

      for (const item of children) {
        // Ignore Google Docs native shortcut/sheets that don't have binary content
        if (item.mimeType === FOLDER_MIME) {
          const folderRelPath = prefix ? `${prefix}/${item.name}` : item.name;
          this.folderIdByPath.set(folderRelPath, item.id);
          if (!shouldTraverseFolder || shouldTraverseFolder(folderRelPath)) {
            subfolderPromises.push(walk(item.id, folderRelPath));
          }
        } else if (item.md5Checksum) {
          const fileRelPath = prefix ? `${prefix}/${item.name}` : item.name;
          fileMap.set(fileRelPath, {
            id: item.id,
            relativePath: fileRelPath,
            md5: item.md5Checksum,
            mtime: new Date(item.modifiedTime).getTime(),
            size: Number(item.size || 0),
          });
        }
      }
      onScanProgress?.(fileMap.size, prefix || "/");

      // Traverse subfolders in small batches to stay fast without hitting rate limits
      const BATCH_SIZE = 4;
      for (let i = 0; i < subfolderPromises.length; i += BATCH_SIZE) {
        await Promise.all(subfolderPromises.slice(i, i + BATCH_SIZE));
      }
    };

    await walk(vaultRootId, "");
    return fileMap;
  }

  public async downloadFile(fileId: string): Promise<ArrayBuffer> {
    const res = await requestUrl({
      url: `${DRIVE_FILES_API}/${fileId}?alt=media`,
      method: "GET",
      headers: await this.authHeaders(),
      throw: false,
    });

    if (res.status !== 200) {
      throw new Error(`ดาวน์โหลดไฟล์ (${fileId}) ไม่สำเร็จ (${res.status}): ${res.text}`);
    }

    return res.arrayBuffer;
  }

  public async uploadFile(
    vaultRootId: string,
    relativePath: string,
    content: ArrayBuffer,
    existingFileId?: string
  ): Promise<{ id: string; md5: string; mtime: number }> {
    const normalized = relativePath.replace(/\\/g, "/");
    const lastSlash = normalized.lastIndexOf("/");
    const folderPath = lastSlash >= 0 ? normalized.slice(0, lastSlash) : "";
    const fileName = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;

    const metadata: Record<string, any> = {
      name: fileName,
    };

    if (!existingFileId) {
      const parentId = await this.ensureSubfolderPath(vaultRootId, folderPath);
      metadata.parents = [parentId];
    }

    const boundary = `-------ObsidianGDriveBoundary${Date.now().toString(16)}`;
    const encoder = new TextEncoder();

    const metaPart = encoder.encode(
      `--${boundary}\r\n` +
        `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
        `${JSON.stringify(metadata)}\r\n` +
        `--${boundary}\r\n` +
        `Content-Type: application/octet-stream\r\n\r\n`
    );
    const footerPart = encoder.encode(`\r\n--${boundary}--`);
    const fileBytes = new Uint8Array(content);

    const bodyBytes = new Uint8Array(metaPart.byteLength + fileBytes.byteLength + footerPart.byteLength);
    bodyBytes.set(metaPart, 0);
    bodyBytes.set(fileBytes, metaPart.byteLength);
    bodyBytes.set(footerPart, metaPart.byteLength + fileBytes.byteLength);

    const url = existingFileId
      ? `${DRIVE_UPLOAD_API}/${existingFileId}?uploadType=multipart&fields=id,md5Checksum,modifiedTime`
      : `${DRIVE_UPLOAD_API}?uploadType=multipart&fields=id,md5Checksum,modifiedTime`;

    const method = existingFileId ? "PATCH" : "POST";

    const res = await requestUrl({
      url,
      method,
      headers: await this.authHeaders({
        "Content-Type": `multipart/related; boundary=${boundary}`,
      }),
      body: bodyBytes.buffer,
      throw: false,
    });

    if (res.status !== 200) {
      throw new Error(`อัปโหลดไฟล์ '${relativePath}' ไม่สำเร็จ (${res.status}): ${res.text}`);
    }

    const data = res.json;
    return {
      id: data.id,
      md5: data.md5Checksum || "",
      mtime: data.modifiedTime ? new Date(data.modifiedTime).getTime() : Date.now(),
    };
  }

  public async trashFile(fileId: string): Promise<void> {
    const res = await requestUrl({
      url: `${DRIVE_FILES_API}/${fileId}`,
      method: "PATCH",
      headers: await this.authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ trashed: true }),
      throw: false,
    });

    if (res.status !== 200 && res.status !== 404) {
      throw new Error(`ย้ายไฟล์บน Drive ลงถังขยะไม่สำเร็จ (${res.status}): ${res.text}`);
    }
  }

  public async readSharedHistory(
    vaultRootId: string
  ): Promise<{ fileId: string; metadata: SharedSyncMetadata | null }> {
    const escapedName = escapeDriveQueryString(SHARED_HISTORY_FILENAME);
    const q = `name = '${escapedName}' and '${vaultRootId}' in parents and trashed = false`;
    const params = new URLSearchParams({
      q,
      fields: "files(id, name, modifiedTime)",
      pageSize: "5",
      spaces: "drive",
    });

    const listRes = await requestUrl({
      url: `${DRIVE_FILES_API}?${params.toString()}`,
      method: "GET",
      headers: await this.authHeaders(),
      throw: false,
    });

    if (listRes.status !== 200) {
      return { fileId: "", metadata: null };
    }

    const files: DriveItem[] = listRes.json?.files || [];
    if (files.length === 0) {
      return { fileId: "", metadata: null };
    }

    const fileId = files[0].id;
    try {
      const buf = await this.downloadFile(fileId);
      const text = new TextDecoder("utf-8").decode(buf);
      const parsed = JSON.parse(text) as SharedSyncMetadata;
      return { fileId, metadata: parsed };
    } catch {
      return { fileId, metadata: null };
    }
  }

  public async writeSharedHistory(
    vaultRootId: string,
    metadata: SharedSyncMetadata,
    existingFileId?: string
  ): Promise<string> {
    const jsonBytes = new TextEncoder().encode(JSON.stringify(metadata, null, 2));
    const up = await this.uploadFile(
      vaultRootId,
      SHARED_HISTORY_FILENAME,
      jsonBytes.buffer,
      existingFileId || undefined
    );
    return up.id;
  }
}
