import { readFile } from "node:fs/promises";
import { getSupportedThinkingLevels, type Models } from "@earendil-works/pi-ai";
import type { MemoryFolders, MemoryNote } from "../agent/memory.ts";
import { requireModel } from "../agent/models.ts";
import { today } from "../bot/memory.ts";
import type { Sql } from "../core/sql.ts";
import { formatTime } from "../core/time.ts";
import {
  atomicWriteFile,
  enforceBudget,
  type HotMemoryOptions,
  mergeRolling,
  PROFILE_MAX_CHARS,
  PROFILE_MAX_LINES,
  profilePath,
  ROLLING_DAYS,
  ROLLING_MAX_CHARS,
  ROLLING_MAX_LINES,
  rollingPath,
} from "./hot.ts";

// Background incremental memory distillation:
// - Reads non-deleted gw_messages after bot_state.memory_distill_cursor (rowid) read-only.
// - Calls an independent lightweight model via env.models.completeSimple(..., { cacheRetention: "short" }).
// - Requires strict JSON { rollingByDate, profileReplace }.
// - Merges & trims the 7-day rolling window in code, atomically writes via temp+rename, then advances cursor & timestamp.
// - Schedules in-process catch-up and periodic runs based on bot_state.memory_distill_at (cross-platform, no systemd).

export const DEFAULT_DISTILL_INTERVAL_HOURS = 24;
export const DEFAULT_DISTILL_MIN_MESSAGES = 20;
const DISTILL_BATCH_SIZE = 200;
const MAX_BATCHES_PER_RUN = 10;
const MAX_TIMER_STEP_MS = 60_000;

const DISTILL_SYSTEM_PROMPT = `You distill recent chat logs into two compact hot-memory files for an AI teammate.
You MUST reply with ONLY a single valid JSON object (no markdown commentary, no extra text) matching this exact schema:
{
  "rollingByDate": {
    "YYYY-MM-DD": ["concise factual bullet about a decision, event, task, or context from that day"]
  },
  "profileReplace": null
}

Rules:
- "rollingByDate": object mapping "YYYY-MM-DD" date strings (from the messages) to arrays of short, specific factual bullets. Omit dates with nothing worth keeping; use {} if nothing in the batch is notable.
- "profileReplace": normally null. Set it to a complete replacement markdown string for profile.md ONLY when the messages reveal a high-confidence, lasting fact or change about the user(s) or shared environment (name, role, timezone, language, core preferences, long-term tools/hosts). Keep it under 2800 characters and 80 lines.
- Never invent facts. Never include passwords, API keys, tokens, or raw secrets.`;

interface DistillOutput {
  rollingByDate: Record<string, string[]>;
  profileReplace: string | null;
}

interface DistillState {
  cursor: number;
  distilledAt?: number;
}

export interface DistillResult {
  ran: boolean;
  processed: number;
  cursor: number;
  written: string[];
  distilledAt?: number;
  skippedReason?: string;
}

export interface DistillConfig {
  enabled: boolean;
  autoMemory: boolean;
  model: string;
  intervalHours: number;
  minMessages: number;
  autoSchedule: boolean;
  hot: HotMemoryOptions;
}

interface DistillMessageRow {
  rowid: number;
  at: number;
  place: string | null;
  place_name: string | null;
  thread: string | null;
  person: string | null;
  person_name: string | null;
  from_me: number;
  text: string;
}

/** Parse and strictly validate the model's JSON output; throws on any malformed structure. */
export function parseDistillOutput(raw: string): DistillOutput {
  let text = raw.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/i.exec(text);
  if (fenced) text = fenced[1]!.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`invalid distillation JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("invalid distillation JSON: top-level value must be a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.rollingByDate !== "object" || obj.rollingByDate === null || Array.isArray(obj.rollingByDate)) {
    throw new Error('invalid distillation JSON: "rollingByDate" must be an object');
  }
  const rollingByDate: Record<string, string[]> = {};
  for (const [day, entries] of Object.entries(obj.rollingByDate as Record<string, unknown>)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      throw new Error(`invalid distillation JSON: rollingByDate key ${JSON.stringify(day)} must be YYYY-MM-DD`);
    }
    if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== "string")) {
      throw new Error(`invalid distillation JSON: rollingByDate[${JSON.stringify(day)}] must be an array of strings`);
    }
    const cleaned = entries.map((entry) => entry.trim()).filter(Boolean);
    if (cleaned.length > 0) rollingByDate[day] = cleaned;
  }
  if (obj.profileReplace !== undefined && obj.profileReplace !== null && typeof obj.profileReplace !== "string") {
    throw new Error('invalid distillation JSON: "profileReplace" must be a string or null');
  }
  const profileReplace = typeof obj.profileReplace === "string" && obj.profileReplace.trim() !== "" ? obj.profileReplace : null;
  return { rollingByDate, profileReplace };
}

export async function readDistillState(sql: Sql): Promise<DistillState> {
  const rows = await sql.all<{ key: string; value: string }>(
    "SELECT key, value FROM bot_state WHERE key IN ('memory_distill_cursor', 'memory_distill_at')",
  );
  const get = (key: string) => rows.find((row) => row.key === key)?.value;
  const rawCursor = get("memory_distill_cursor");
  const rawAt = get("memory_distill_at");
  const cursor = rawCursor !== undefined && Number.isFinite(Number(rawCursor)) ? Number(rawCursor) : 0;
  const distilledAt = rawAt !== undefined && Number.isFinite(Number(rawAt)) ? Number(rawAt) : undefined;
  return { cursor, ...(distilledAt === undefined ? {} : { distilledAt }) };
}

export async function countPendingDistillMessages(sql: Sql, cursor: number): Promise<number> {
  const row = await sql.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM gw_messages WHERE rowid > ? AND deleted_at IS NULL AND trim(text) != ''",
    cursor,
  );
  return row?.n ?? 0;
}

function formatDistillPrompt(
  messages: readonly DistillMessageRow[],
  currentProfile: string,
  currentRolling: string,
  now: Date,
): string {
  const formatted = messages.map((msg) => {
    const day = today(new Date(msg.at));
    const who = msg.from_me === 1 ? "bot" : msg.person_name ? `${msg.person_name} (${msg.person ?? "?"})` : (msg.person ?? "?");
    const where = msg.place_name ? `${msg.place_name} (${msg.place ?? "?"})` : (msg.place ?? "?");
    const body = msg.text.replace(/\r?\n/g, " ");
    return `- [${day} | ${formatTime(msg.at)}] ${where} | ${who}: ${body}`;
  });
  return [
    `Today: ${today(now)}`,
    "",
    "## Current profile.md",
    currentProfile.trim() || "(empty)",
    "",
    "## Current rolling-7d.md",
    currentRolling.trim() || "(empty)",
    "",
    `## New messages (${messages.length})`,
    ...formatted,
  ].join("\n");
}

function summarizeDistillNote(updatedDates: readonly string[], profileUpdated: boolean, processed: number): string {
  const parts: string[] = [];
  if (profileUpdated) parts.push("profile.md replaced");
  if (updatedDates.length > 0) parts.push(`rolling-7d.md updated for ${updatedDates.join(", ")}`);
  if (parts.length === 0) parts.push("hot memory refreshed");
  return `${parts.join("; ")} (from ${processed} message${processed === 1 ? "" : "s"}).`;
}

/**
 * Run incremental background distillation once (handling up to MAX_BATCHES_PER_RUN batches of new non-deleted messages).
 * Never mutates files or advances cursor if the model fails or returns invalid JSON.
 */
export async function distillOnce(options: {
  sql: Sql;
  models: Models;
  modelName: string;
  folders: MemoryFolders;
  hot?: HotMemoryOptions;
  onNote?: (note: MemoryNote) => void;
  now?: () => number;
  signal?: AbortSignal;
}): Promise<DistillResult> {
  const nowFn = options.now ?? (() => Date.now());
  const state = await readDistillState(options.sql);
  let cursor = state.cursor;
  let processed = 0;
  const writtenSet = new Set<string>();
  const updatedDates = new Set<string>();
  let profileUpdated = false;
  let distilledAt = state.distilledAt;

  const model = await requireModel(options.models, options.modelName, (provider, id) => options.models.getModel(provider, id));
  const levels = getSupportedThinkingLevels(model);
  const reasoning = (["minimal", "low"] as const).find((level) => levels.includes(level));

  const profFile = profilePath(options.folders.shared);
  const rollFile = rollingPath(options.folders.own);
  const profileMaxChars = options.hot?.profileMaxChars ?? PROFILE_MAX_CHARS;
  const profileMaxLines = options.hot?.profileMaxLines ?? PROFILE_MAX_LINES;
  const rollingDays = options.hot?.rollingDays ?? ROLLING_DAYS;
  const rollingMaxChars = options.hot?.rollingMaxChars ?? ROLLING_MAX_CHARS;
  const rollingMaxLines = options.hot?.rollingMaxLines ?? ROLLING_MAX_LINES;

  for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch++) {
    if (options.signal?.aborted) throw options.signal.reason ?? new Error("distillation aborted");
    const rows = await options.sql.all<DistillMessageRow>(
      `SELECT m.rowid AS rowid, m.at, m.place, pl.name AS place_name, m.thread, m.person, p.name AS person_name, m.from_me, m.text
       FROM gw_messages m
       LEFT JOIN gw_people p ON p.address = m.person
       LEFT JOIN gw_places pl ON pl.address = m.place
       WHERE m.rowid > ? AND m.deleted_at IS NULL AND trim(m.text) != ''
       ORDER BY m.rowid ASC
       LIMIT ?`,
      cursor,
      DISTILL_BATCH_SIZE,
    );
    if (rows.length === 0) break;

    const nowMs = nowFn();
    const nowDate = new Date(nowMs);
    const [currentProfile, currentRolling] = await Promise.all([
      readFile(profFile, "utf8").catch(() => ""),
      readFile(rollFile, "utf8").catch(() => ""),
    ]);

    const userPrompt = formatDistillPrompt(rows, currentProfile, currentRolling, nowDate);
    const reply = await options.models.completeSimple(
      model,
      { systemPrompt: DISTILL_SYSTEM_PROMPT, messages: [{ role: "user", content: userPrompt, timestamp: nowMs }] },
      {
        cacheRetention: "short",
        ...(reasoning ? { reasoning } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
    if (reply.stopReason === "error" || reply.stopReason === "aborted") {
      throw new Error(reply.errorMessage ?? reply.stopReason);
    }

    const rawText = reply.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    const parsed = parseDistillOutput(rawText);

    const nextRolling = mergeRolling(currentRolling, parsed.rollingByDate, {
      rollingDays,
      maxChars: rollingMaxChars,
      maxLines: rollingMaxLines,
      now: nowDate,
    });
    const nextProfile =
      parsed.profileReplace !== null ? enforceBudget(parsed.profileReplace, profileMaxChars, profileMaxLines) : undefined;

    if (nextRolling !== currentRolling.replace(/\r\n/g, "\n").trim() && nextRolling !== "") {
      await atomicWriteFile(rollFile, `${nextRolling}\n`);
      writtenSet.add(rollFile);
      for (const date of Object.keys(parsed.rollingByDate)) updatedDates.add(date);
    }
    if (nextProfile !== undefined && nextProfile !== "" && nextProfile !== currentProfile.replace(/\r\n/g, "\n").trim()) {
      await atomicWriteFile(profFile, `${nextProfile}\n`);
      writtenSet.add(profFile);
      profileUpdated = true;
    }

    const nextCursor = rows.at(-1)!.rowid;
    const finishedAt = nowFn();
    await options.sql.transaction(async (tx) => {
      await tx.run(
        "INSERT INTO bot_state (key, value) VALUES ('memory_distill_cursor', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        String(nextCursor),
      );
      await tx.run(
        "INSERT INTO bot_state (key, value) VALUES ('memory_distill_at', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        String(finishedAt),
      );
    });
    cursor = nextCursor;
    distilledAt = finishedAt;
    processed += rows.length;
    if (rows.length < DISTILL_BATCH_SIZE) break;
  }

  const written = [...writtenSet];
  if (written.length > 0) {
    options.onNote?.({
      source: "distill",
      written,
      deleted: [],
      summary: summarizeDistillNote([...updatedDates].sort().reverse(), profileUpdated, processed),
    });
  }

  return {
    ran: processed > 0,
    processed,
    cursor,
    written,
    ...(distilledAt === undefined ? {} : { distilledAt }),
    ...(processed === 0 ? { skippedReason: "no new messages" } : {}),
  };
}

/**
 * Cross-platform in-process persistent scheduler for background memory distillation.
 * Reads `bot_state.memory_distill_at` on startup so missed runs after restarts/power-offs catch up automatically
 * once `intervalHours` has elapsed and at least `minMessages` new non-deleted messages exist. Does not depend on systemd.
 */
export class DistillScheduler {
  readonly #sql: Sql;
  readonly #models: Models;
  readonly #folders: MemoryFolders;
  readonly #getConfig: () => DistillConfig;
  readonly #onNote: (note: MemoryNote) => void;
  readonly #log: (message: string, data?: Record<string, unknown>) => void;
  readonly #now: () => number;
  #timer: NodeJS.Timeout | undefined;
  #running: Promise<DistillResult> | undefined;
  #abort: AbortController | undefined;
  #stopping = false;
  #started = false;

  constructor(options: {
    sql: Sql;
    models: Models;
    folders: MemoryFolders;
    getConfig: () => DistillConfig;
    onNote: (note: MemoryNote) => void;
    log: (message: string, data?: Record<string, unknown>) => void;
    now?: () => number;
  }) {
    this.#sql = options.sql;
    this.#models = options.models;
    this.#folders = options.folders;
    this.#getConfig = options.getConfig;
    this.#onNote = options.onNote;
    this.#log = options.log;
    this.#now = options.now ?? (() => Date.now());
  }

  start(): void {
    if (this.#started || this.#stopping) return;
    this.#started = true;
    void this.#checkAndSchedule();
  }

  reconfigure(): void {
    if (!this.#started || this.#stopping) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    void this.#checkAndSchedule();
  }

  nudge(): void {
    if (!this.#started || this.#stopping) return;
    void this.#checkAndSchedule();
  }

  async runManual(options: { model?: string } = {}): Promise<DistillResult> {
    if (this.#stopping) throw new Error("bot is stopping");
    const cfg = this.#getConfig();
    const modelName = options.model ?? cfg.model;
    return this.#enqueue((signal) =>
      distillOnce({
        sql: this.#sql,
        models: this.#models,
        modelName,
        folders: this.#folders,
        hot: cfg.hot,
        onNote: this.#onNote,
        now: this.#now,
        signal,
      }),
    );
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#abort?.abort(new Error("bot stopping"));
    await this.#running?.catch(() => {});
  }

  async #enqueue(task: (signal: AbortSignal) => Promise<DistillResult>): Promise<DistillResult> {
    if (this.#running) {
      await this.#running.catch(() => {});
      if (this.#stopping) throw new Error("bot is stopping");
      return this.#enqueue(task);
    }
    const controller = new AbortController();
    this.#abort = controller;
    const promise = task(controller.signal).finally(() => {
      if (this.#running === promise) this.#running = undefined;
      if (this.#abort === controller) this.#abort = undefined;
    });
    this.#running = promise;
    return promise;
  }

  async #checkAndSchedule(): Promise<void> {
    if (this.#stopping) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;

    const cfg = this.#getConfig();
    if (!cfg.autoMemory || !cfg.enabled || !cfg.autoSchedule) return;

    try {
      const intervalMs = Math.max(100, cfg.intervalHours * 3_600_000);
      const state = await readDistillState(this.#sql);
      if (this.#stopping) return;

      const now = this.#now();
      const elapsed = state.distilledAt === undefined ? Infinity : now - state.distilledAt;
      if (elapsed >= intervalMs) {
        const pending = await countPendingDistillMessages(this.#sql, state.cursor);
        if (this.#stopping) return;
        if (pending >= Math.max(1, cfg.minMessages)) {
          const result = await this.#enqueue((signal) =>
            distillOnce({
              sql: this.#sql,
              models: this.#models,
              modelName: cfg.model,
              folders: this.#folders,
              hot: cfg.hot,
              onNote: this.#onNote,
              now: this.#now,
              signal,
            }),
          );
          if (result.ran) {
            this.#log("memory distill", { processed: result.processed, cursor: result.cursor, written: result.written.length });
          }
        }
      }
    } catch (error) {
      if (!this.#stopping) this.#log("memory distill failed", { error: error instanceof Error ? error.message : String(error) });
    }

    if (this.#stopping) return;
    const nextCfg = this.#getConfig();
    if (!nextCfg.autoMemory || !nextCfg.enabled || !nextCfg.autoSchedule) return;
    const intervalMs = Math.max(100, nextCfg.intervalHours * 3_600_000);
    const delay = Math.max(50, Math.min(intervalMs, MAX_TIMER_STEP_MS));
    this.#timer = setTimeout(() => void this.#checkAndSchedule(), delay);
    this.#timer.unref();
  }
}
