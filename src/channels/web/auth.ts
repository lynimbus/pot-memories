import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ChannelRequest } from "../../core/channel.ts";
import { expandHome, readSecrets, writeSecrets } from "../../core/env-file.ts";

const TOKEN_KEY = "POTS_WEB_TOKEN";
const COOKIE_PREFIX = "pots_web_";

/**
 * Where the local Web Chat token lives: config.secrets if given, otherwise <POTS_HOME>/secrets/web-<bot>-<channel>.env
 * (or inside botDir if botDir is not under a bots/ folder, e.g. in isolated unit tests).
 */
export function webSecretFile(botDir: string, channelId: string, configSecrets?: unknown): string {
  if (typeof configSecrets === "string" && configSecrets.trim()) return expandHome(configSecrets.trim());
  const parent = dirname(botDir);
  if (basename(parent) === "bots") {
    return join(dirname(parent), "secrets", `web-${basename(botDir)}-${channelId}.env`);
  }
  if (process.env.POTS_HOME) {
    return join(process.env.POTS_HOME, "secrets", `web-${basename(botDir)}-${channelId}.env`);
  }
  return join(botDir, `web-${channelId}.env`);
}

/** Read the local Web Chat token, or generate and persist a fresh 256-bit token with 0600 permissions. */
export function ensureWebToken(secretFile: string): string {
  if (existsSync(secretFile)) {
    try {
      const existing = readSecrets(secretFile, [TOKEN_KEY])[TOKEN_KEY];
      if (existing && existing.length >= 16) return existing;
    } catch {
      // Missing key in existing file: generate and write it while keeping any other lines.
    }
  }
  const token = randomBytes(32).toString("base64url");
  writeSecrets(secretFile, { [TOKEN_KEY]: token });
  return token;
}

export function webCookieName(channelId: string): string {
  return `${COOKIE_PREFIX}${channelId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
}

export function extractRequestToken(request: ChannelRequest, channelId: string): string | undefined {
  const auth = header(request, "authorization");
  if (auth && /^Bearer\s+(\S+)$/i.test(auth)) {
    return /^Bearer\s+(\S+)$/i.exec(auth)![1]!;
  }
  const custom = header(request, "x-pots-token");
  if (custom) return custom;
  const queryAt = request.url.indexOf("?");
  if (queryAt >= 0) {
    const params = new URLSearchParams(request.url.slice(queryAt + 1));
    const qToken = params.get("token")?.trim();
    if (qToken) return qToken;
  }
  const cookieHeader = header(request, "cookie");
  if (cookieHeader) {
    const target = webCookieName(channelId);
    for (const part of cookieHeader.split(";")) {
      const eq = part.indexOf("=");
      if (eq > 0 && part.slice(0, eq).trim() === target) {
        const value = part.slice(eq + 1).trim();
        if (value) return value;
      }
    }
  }
  return undefined;
}

export function verifyToken(candidate: string | undefined, expected: string): boolean {
  if (!candidate || !expected) return false;
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function header(request: ChannelRequest, name: string): string | undefined {
  const value = request.headers[name];
  if (Array.isArray(value)) return value[0]?.trim() || undefined;
  return typeof value === "string" ? value.trim() || undefined : undefined;
}
