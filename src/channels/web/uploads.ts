import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, stat } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import type { FileInfo } from "../../core/channel.ts";
import { expandHome } from "../../core/env-file.ts";
import { MAX_FILE_BYTES } from "../../gateway/files.ts";
import { contentType } from "../../pages/files.ts";

const UPLOAD_SUBDIR = join("files", "web-uploads");
const ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export interface StoredUpload {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly url: string;
  readonly previewUrl: string;
}

/**
 * Local attachment storage for the Web channel inside `<botDir>/files/web-uploads/`.
 * Uploaded files use opaque IDs (`web-file:<id>`) so browser previews and `ChannelAdapter.fetchFile` both work
 * cleanly without exposing arbitrary filesystem paths.
 */
export class WebUploads {
  readonly #dir: string;

  constructor(botDir: string) {
    this.#dir = join(botDir, UPLOAD_SUBDIR);
  }

  async saveBytes(bytes: Uint8Array, rawName?: string, rawType?: string): Promise<StoredUpload> {
    if (bytes.byteLength === 0) throw new Error("file is empty");
    if (bytes.byteLength > MAX_FILE_BYTES) {
      throw new Error(`file exceeds ${MAX_FILE_BYTES / 1024 / 1024} MB limit`);
    }
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    const id = randomUUID().replace(/-/g, "");
    const name = sanitizeName(rawName, rawType);
    const type = normalizeMime(rawType, name);
    const filePath = join(this.#dir, `${id}__${name}`);
    writeFileSync(filePath, bytes, { mode: 0o600 });
    return {
      id,
      name,
      type,
      size: bytes.byteLength,
      url: `web-file:${id}`,
      previewUrl: `./api/file/${id}`,
    };
  }

  /** Register an existing local file on disk (e.g. from `call web send`) so the browser can preview/download it. */
  async registerLocalFile(localPath: string, rawName?: string, rawType?: string): Promise<StoredUpload> {
    const resolved = resolve(expandHome(localPath));
    const info = await stat(resolved);
    if (!info.isFile()) throw new Error(`not a regular file: ${localPath}`);
    if (info.size > MAX_FILE_BYTES) throw new Error(`file exceeds ${MAX_FILE_BYTES / 1024 / 1024} MB limit`);
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    const id = randomUUID().replace(/-/g, "");
    const name = sanitizeName(rawName ?? basename(resolved), rawType);
    const type = normalizeMime(rawType, name);
    await copyFile(resolved, join(this.#dir, `${id}__${name}`));
    return {
      id,
      name,
      type,
      size: info.size,
      url: `web-file:${id}`,
      previewUrl: `./api/file/${id}`,
    };
  }

  async readById(id: string): Promise<{ data: Buffer; name: string; type: string } | undefined> {
    if (!ID_PATTERN.test(id) || !existsSync(this.#dir)) return undefined;
    const prefix = `${id}__`;
    const entries = await readdir(this.#dir).catch(() => []);
    const match = entries.find((entry) => entry.startsWith(prefix));
    if (!match) return undefined;
    const full = join(this.#dir, match);
    const info = await stat(full).catch(() => undefined);
    if (!info?.isFile()) return undefined;
    const name = match.slice(prefix.length) || "file";
    const data = await readFile(full);
    return { data, name, type: contentType(name) };
  }

  async fetchFile(file: FileInfo): Promise<Uint8Array> {
    const id = /^web-file:([A-Za-z0-9_-]{8,64})$/.exec(file.url ?? "")?.[1];
    if (!id) throw new Error(`not a web-file URL: ${file.url ?? ""}`);
    const found = await this.readById(id);
    if (!found) throw new Error(`uploaded file ${id} not found`);
    return found.data;
  }

  ensureDirSync(): void {
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
  }
}

export function previewUrlForFile(file: FileInfo): string | undefined {
  const id = /^web-file:([A-Za-z0-9_-]{8,64})$/.exec(file.url ?? "")?.[1];
  return id ? `./api/file/${id}` : file.url;
}

function sanitizeName(rawName: string | undefined, rawType: string | undefined): string {
  const base = basename((rawName ?? "").replace(/\\/g, "/"))
    .replace(/[\u0000-\u001f<>:"/|?*]+/g, "_")
    .trim();
  if (base && !/^\.+$/.test(base)) return base.slice(0, 120);
  const ext = extensionFromMime(rawType);
  return `attachment${ext}`;
}

function normalizeMime(rawType: string | undefined, name: string): string {
  const cleaned = rawType?.split(";")[0]?.trim();
  if (cleaned && cleaned !== "application/octet-stream") return cleaned;
  const inferred = contentType(name);
  if (inferred !== "application/octet-stream") return inferred.split(";")[0]!;
  return cleaned || "application/octet-stream";
}

function extensionFromMime(mime: string | undefined): string {
  const clean = mime?.split(";")[0]?.trim().toLowerCase();
  switch (clean) {
    case "image/png":
      return ".png";
    case "image/jpeg":
      return ".jpg";
    case "image/webp":
      return ".webp";
    case "image/gif":
      return ".gif";
    case "image/svg+xml":
      return ".svg";
    case "application/pdf":
      return ".pdf";
    case "text/plain":
      return ".txt";
    case "application/json":
      return ".json";
    default:
      return extname(clean ?? "") || ".bin";
  }
}
