import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { FileInfo } from "../../core/channel.ts";
import { previewUrlForFile } from "./uploads.ts";

export interface WebButton {
  readonly id: string;
  readonly text: string;
  readonly style?: "primary" | "danger" | "default";
  readonly url?: string;
  readonly data?: string;
}

interface WebFileView {
  readonly name?: string;
  readonly type?: string;
  readonly size?: number;
  readonly url?: string;
  readonly previewUrl?: string;
}

interface WebReactionView {
  readonly emoji: string;
  readonly fromMe: boolean;
  readonly person?: string;
}

export interface WebMessage {
  readonly address: string;
  readonly channel: string;
  readonly place: string | null;
  readonly placeName: string | null;
  readonly fromMe: boolean;
  readonly person: string | null;
  readonly personName: string | null;
  readonly text: string;
  readonly at: number;
  readonly editedAt: number | null;
  readonly replyTo: string | null;
  readonly seq: number;
  readonly files?: readonly WebFileView[];
  readonly buttons?: readonly (readonly WebButton[])[];
  readonly reactions?: readonly WebReactionView[];
  readonly clickedButtons?: readonly string[];
}

export interface HistoryResult {
  readonly messages: WebMessage[];
  readonly hasMore: boolean;
  readonly nextBefore?: { readonly at: number; readonly seq: number };
}

interface MessageRow {
  address: string;
  channel: string;
  place: string | null;
  place_name: string | null;
  from_me: number;
  person: string | null;
  person_name: string | null;
  text: string;
  at: number;
  edited_at: number | null;
  reply_to: string | null;
  files: string | null;
  raw: string | null;
  seq: number;
}

interface ReactionRow {
  message: string;
  kind: string;
  text: string | null;
  from_me: number;
  person: string | null;
}

interface InteractionRow {
  message: string;
  raw: string | null;
}

/** Load chronological message history from bot.sqlite (read-only) with cursor pagination. */
export function loadWebHistory(
  botDir: string,
  options: {
    readonly place?: string;
    readonly scope?: "web" | "all";
    readonly limit?: number;
    readonly beforeAt?: number;
    readonly beforeSeq?: number;
  } = {},
): HistoryResult {
  const dbPath = join(botDir, "bot.sqlite");
  if (!existsSync(dbPath)) return { messages: [], hasMore: false };
  const limit = clamp(options.limit ?? 80, 1, 200);
  const scope = options.scope ?? "web";

  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
  try {
    const hasMessages = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gw_messages'").get();
    if (!hasMessages) return { messages: [], hasMore: false };

    const where: string[] = ["m.deleted_at IS NULL"];
    const params: (string | number)[] = [];
    if (scope === "web" && options.place) {
      where.push("m.place = ?");
      params.push(options.place);
    }
    if (options.beforeAt !== undefined) {
      if (options.beforeSeq !== undefined) {
        where.push("(m.at < ? OR (m.at = ? AND m.rowid < ?))");
        params.push(options.beforeAt, options.beforeAt, options.beforeSeq);
      } else {
        where.push("m.at < ?");
        params.push(options.beforeAt);
      }
    }

    const rows = db
      .prepare(
        `SELECT m.address, m.channel, m.place, pl.name AS place_name, m.from_me, m.person, p.name AS person_name,
                m.text, m.at, m.edited_at, m.reply_to, m.files, m.raw, m.rowid AS seq
         FROM gw_messages m
         LEFT JOIN gw_places pl ON pl.address = m.place
         LEFT JOIN gw_people p ON p.address = m.person
         WHERE ${where.join(" AND ")}
         ORDER BY m.at DESC, m.rowid DESC
         LIMIT ?`,
      )
      .all(...params, limit + 1) as unknown as MessageRow[];

    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const chronological = sliced.reverse();
    const addresses = chronological.map((row) => row.address);

    const reactionsByMsg = loadReactions(db, addresses);
    const clickedByMsg = loadClickedButtons(db, addresses);

    const messages = chronological.map((row): WebMessage => {
      const files = parseFiles(row.files);
      const buttons = parseButtonsFromRaw(row.raw);
      const reactions = reactionsByMsg.get(row.address);
      const clicked = clickedByMsg.get(row.address);
      return {
        address: row.address,
        channel: row.channel,
        place: row.place,
        placeName: row.place_name,
        fromMe: row.from_me === 1,
        person: row.person,
        personName: row.person_name,
        text: row.text,
        at: row.at,
        editedAt: row.edited_at,
        replyTo: row.reply_to,
        seq: row.seq,
        ...(files.length > 0 ? { files } : {}),
        ...(buttons.length > 0 ? { buttons } : {}),
        ...(reactions && reactions.length > 0 ? { reactions } : {}),
        ...(clicked && clicked.length > 0 ? { clickedButtons: clicked } : {}),
      };
    });

    const first = messages[0];
    return {
      messages,
      hasMore,
      ...(hasMore && first ? { nextBefore: { at: first.at, seq: first.seq } } : {}),
    };
  } finally {
    db.close();
  }
}

function loadReactions(db: DatabaseSync, addresses: readonly string[]): Map<string, WebReactionView[]> {
  const result = new Map<string, WebReactionView[]>();
  if (addresses.length === 0) return result;
  const rows = db
    .prepare(
      `SELECT message, kind, text, from_me, person
       FROM gw_events
       WHERE kind IN ('reaction_added', 'reaction_removed') AND message IN (SELECT value FROM json_each(?))
       ORDER BY id ASC`,
    )
    .all(JSON.stringify(addresses)) as unknown as ReactionRow[];
  for (const row of rows) {
    if (!row.text) continue;
    const list = result.get(row.message) ?? [];
    const idx = list.findIndex((item) => item.emoji === row.text && item.fromMe === (row.from_me === 1) && item.person === (row.person ?? undefined));
    if (row.kind === "reaction_added" && idx < 0) {
      list.push({ emoji: row.text, fromMe: row.from_me === 1, ...(row.person ? { person: row.person } : {}) });
    } else if (row.kind === "reaction_removed" && idx >= 0) {
      list.splice(idx, 1);
    }
    if (list.length > 0) result.set(row.message, list);
    else result.delete(row.message);
  }
  return result;
}

function loadClickedButtons(db: DatabaseSync, addresses: readonly string[]): Map<string, string[]> {
  const result = new Map<string, string[]>();
  if (addresses.length === 0) return result;
  const rows = db
    .prepare(
      `SELECT message, raw
       FROM gw_events
       WHERE kind = 'interaction' AND message IN (SELECT value FROM json_each(?))
       ORDER BY id ASC`,
    )
    .all(JSON.stringify(addresses)) as unknown as InteractionRow[];
  for (const row of rows) {
    if (!row.raw) continue;
    try {
      const parsed = JSON.parse(row.raw) as { buttonId?: unknown; data?: unknown };
      const id = typeof parsed.buttonId === "string" ? parsed.buttonId : typeof parsed.data === "string" ? parsed.data : undefined;
      if (!id) continue;
      const list = result.get(row.message) ?? [];
      if (!list.includes(id)) list.push(id);
      result.set(row.message, list);
    } catch {
      // Ignore malformed raw interaction JSON.
    }
  }
  return result;
}

function parseFiles(raw: string | null): WebFileView[] {
  if (!raw) return [];
  try {
    const list = JSON.parse(raw) as unknown;
    if (!Array.isArray(list)) return [];
    return list
      .filter((item): item is FileInfo => typeof item === "object" && item !== null)
      .map((file) => {
        const previewUrl = previewUrlForFile(file);
        return {
          ...(file.name ? { name: file.name } : {}),
          ...(file.type ? { type: file.type } : {}),
          ...(typeof file.size === "number" ? { size: file.size } : {}),
          ...(file.url ? { url: file.url } : {}),
          ...(previewUrl ? { previewUrl } : {}),
        };
      });
  } catch {
    return [];
  }
}

function parseButtonsFromRaw(raw: string | null): WebButton[][] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { buttons?: unknown };
    return normalizeButtons(parsed.buttons);
  } catch {
    return [];
  }
}

export function normalizeButtons(input: unknown): WebButton[][] {
  if (!Array.isArray(input) || input.length === 0) return [];
  const rows: unknown[][] = Array.isArray(input[0]) ? (input as unknown[][]) : [input];
  const out: WebButton[][] = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const buttons: WebButton[] = [];
    for (const item of row) {
      if (typeof item !== "object" || item === null) continue;
      const b = item as Record<string, unknown>;
      const text = typeof b.text === "string" ? b.text.trim() : typeof b.label === "string" ? b.label.trim() : "";
      if (!text) continue;
      const data = typeof b.data === "string" ? b.data : typeof b.callback_data === "string" ? b.callback_data : undefined;
      const id = typeof b.id === "string" && b.id ? b.id : data ?? text;
      const url = typeof b.url === "string" && /^https?:\/\/|^\/(?!\/)/i.test(b.url) ? b.url : undefined;
      const style = b.style === "primary" || b.style === "danger" || b.style === "default" ? b.style : undefined;
      buttons.push({
        id,
        text,
        ...(style ? { style } : {}),
        ...(url ? { url } : {}),
        ...(data !== undefined ? { data } : {}),
      });
    }
    if (buttons.length > 0) out.push(buttons);
  }
  return out;
}

function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, Math.floor(n)));
}
