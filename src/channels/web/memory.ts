import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { request } from "node:http";
import { basename, dirname, join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { botPaths, readDefinition } from "../../bot/definition.ts";
import { listMemoryFiles, loadIndex, memoryProgress } from "../../bot/memory.ts";
import { MEMORY_DIR } from "../../core/home.ts";
import type { Sql, SqlExecutor } from "../../core/sql.ts";
import { type ColdSearchHit, SqliteFtsColdStore } from "../../memory/cold.ts";
import { countPendingDistillMessages, type DistillResult, readDistillState } from "../../memory/distill.ts";
import {
  loadHotMemory,
  parseRollingSections,
  PROFILE_MAX_CHARS,
  PROFILE_MAX_LINES,
  profilePath,
  ROLLING_DAYS,
  ROLLING_MAX_CHARS,
  ROLLING_MAX_LINES,
  rollingPath,
} from "../../memory/hot.ts";
import { parseTimestampInput } from "../../memory/tool.ts";

interface MemoryLayerStats {
  readonly text: string;
  readonly chars: number;
  readonly lines: number;
  readonly maxChars: number;
  readonly maxLines: number;
  readonly path: string;
}

export interface MemorySnapshot {
  readonly autoMemory: boolean;
  readonly hotEnabled: boolean;
  readonly coldEnabled: boolean;
  readonly distillEnabled: boolean;
  readonly distillIntervalHours: number;
  readonly distillMinMessages: number;
  readonly profile: MemoryLayerStats;
  readonly rolling: MemoryLayerStats & {
    readonly days: number;
    readonly sections: { readonly date: string; readonly items: readonly string[] }[];
  };
  readonly indexes: {
    readonly own: {
      readonly path: string;
      readonly status: string;
      readonly text: string;
      readonly missing: readonly string[];
      readonly unlisted: readonly string[];
      readonly expired: readonly string[];
    };
    readonly shared: {
      readonly path: string;
      readonly status: string;
      readonly text: string;
      readonly missing: readonly string[];
      readonly unlisted: readonly string[];
      readonly expired: readonly string[];
    };
  };
  readonly topicFiles: string;
  readonly distill: {
    readonly cursor: number;
    readonly distilledAt: number | null;
    readonly pendingMessages: number;
    readonly tidiedAt: number | null;
    readonly changesSinceTidy: number;
  };
}

export interface ColdSearchResponse {
  readonly enabled: boolean;
  readonly hits: ColdSearchHit[];
  readonly note?: string;
}

function resolveSharedMemoryDir(botDir: string): string {
  const parent = dirname(botDir);
  if (basename(parent) === "bots") return join(dirname(parent), "memory");
  if (process.env.POTS_HOME) return join(process.env.POTS_HOME, "memory");
  return MEMORY_DIR;
}

/** Create a strictly read-only Sql adapter backed by node:sqlite's DatabaseSync({ readOnly: true }). */
function createReadOnlySql(db: DatabaseSync): Sql {
  const executor: SqlExecutor = {
    exec: async () => {
      throw new Error("read-only SQLite connection");
    },
    run: async () => {
      throw new Error("read-only SQLite connection");
    },
    get: async <T extends object>(sql: string, ...params: unknown[]) => {
      return db.prepare(sql).get(...(params as SQLInputValue[])) as T | undefined;
    },
    all: async <T extends object>(sql: string, ...params: unknown[]) => {
      return db.prepare(sql).all(...(params as SQLInputValue[])) as unknown as T[];
    },
  };
  return {
    ...executor,
    transaction: async <T>(callback: (tx: SqlExecutor) => Promise<T>) => callback(executor),
  };
}

export async function readMemorySnapshot(botDir: string): Promise<MemorySnapshot> {
  const ownDir = join(botDir, "memory");
  const sharedDir = resolveSharedMemoryDir(botDir);

  let autoMemory = true;
  let hotEnabled = true;
  let coldEnabled = true;
  let distillEnabled = false;
  let distillIntervalHours = 24;
  let distillMinMessages = 20;
  let profileMaxChars = PROFILE_MAX_CHARS;
  let profileMaxLines = PROFILE_MAX_LINES;
  let rollingDays = ROLLING_DAYS;
  let rollingMaxChars = ROLLING_MAX_CHARS;
  let rollingMaxLines = ROLLING_MAX_LINES;
  let hotOpts = {};

  const defFile = join(botDir, "bot.json");
  if (existsSync(defFile)) {
    try {
      const { definition } = readDefinition(defFile);
      const s = definition.settings;
      autoMemory = s.autoMemory;
      hotOpts = s.memoryHot;
      hotEnabled = s.memoryHot.enabled !== false;
      coldEnabled = s.memoryCold.enabled !== false;
      distillEnabled = s.memoryDistill.enabled === true;
      distillIntervalHours = s.memoryDistill.intervalHours ?? 24;
      distillMinMessages = s.memoryDistill.minMessages ?? 20;
      profileMaxChars = s.memoryHot.profileMaxChars ?? PROFILE_MAX_CHARS;
      profileMaxLines = s.memoryHot.profileMaxLines ?? PROFILE_MAX_LINES;
      rollingDays = s.memoryHot.rollingDays ?? ROLLING_DAYS;
      rollingMaxChars = s.memoryHot.rollingMaxChars ?? ROLLING_MAX_CHARS;
      rollingMaxLines = s.memoryHot.rollingMaxLines ?? ROLLING_MAX_LINES;
    } catch {
      // Fallback to defaults when bot.json is absent or being edited.
    }
  }

  const [hot, rawProfile, rawRolling, ownIndex, sharedIndex, topicFiles] = await Promise.all([
    loadHotMemory({ own: ownDir, shared: sharedDir }, { ...hotOpts, enabled: true }),
    readFile(profilePath(sharedDir), "utf8").catch(() => ""),
    readFile(rollingPath(ownDir), "utf8").catch(() => ""),
    loadIndex(ownDir),
    loadIndex(sharedDir),
    listMemoryFiles({ own: ownDir, shared: sharedDir }),
  ]);

  const profileText = hot.profile || rawProfile.trim();
  const rollingText = hot.rolling || rawRolling.trim();
  const sections = [...parseRollingSections(rollingText).entries()].map(([date, items]) => ({ date, items }));

  let cursor = 0;
  let distilledAt: number | null = null;
  let pendingMessages = 0;
  let tidiedAt: number | null = null;
  let changesSinceTidy = 0;

  const dbPath = join(botDir, "bot.sqlite");
  if (existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
    try {
      const sql = createReadOnlySql(db);
      const hasState = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_state'").get();
      if (hasState) {
        const [distillState, progress] = await Promise.all([readDistillState(sql), memoryProgress(sql)]);
        cursor = distillState.cursor;
        distilledAt = distillState.distilledAt ?? null;
        tidiedAt = progress.tidiedAt ?? null;
        changesSinceTidy = progress.changes;
      }
      const hasMsgs = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gw_messages'").get();
      if (hasMsgs) {
        pendingMessages = await countPendingDistillMessages(sql, cursor);
      }
    } finally {
      db.close();
    }
  }

  const countLines = (t: string) => (t ? t.split("\n").length : 0);

  return {
    autoMemory,
    hotEnabled,
    coldEnabled,
    distillEnabled,
    distillIntervalHours,
    distillMinMessages,
    profile: {
      text: profileText,
      chars: profileText.length,
      lines: countLines(profileText),
      maxChars: profileMaxChars,
      maxLines: profileMaxLines,
      path: profilePath(sharedDir),
    },
    rolling: {
      text: rollingText,
      chars: rollingText.length,
      lines: countLines(rollingText),
      maxChars: rollingMaxChars,
      maxLines: rollingMaxLines,
      days: rollingDays,
      path: rollingPath(ownDir),
      sections,
    },
    indexes: {
      own: { path: join(ownDir, "MEMORY.md"), ...ownIndex },
      shared: { path: join(sharedDir, "MEMORY.md"), ...sharedIndex },
    },
    topicFiles,
    distill: {
      cursor,
      distilledAt,
      pendingMessages,
      tidiedAt,
      changesSinceTidy,
    },
  };
}

/** Query the FTS5 ColdMemoryStore directly in read-only mode. */
export async function searchColdMemory(
  botDir: string,
  params: {
    readonly query: string;
    readonly since?: string;
    readonly until?: string;
    readonly place?: string;
    readonly person?: string;
    readonly limit?: number;
  },
): Promise<ColdSearchResponse> {
  const q = params.query.trim();
  if (!q) return { enabled: true, hits: [] };

  let coldEnabled = true;
  let defaultLimit = 20;
  const defFile = join(botDir, "bot.json");
  if (existsSync(defFile)) {
    try {
      const { definition } = readDefinition(defFile);
      coldEnabled = definition.settings.memoryCold.enabled !== false;
      defaultLimit = definition.settings.memoryCold.defaultLimit ?? 20;
    } catch {
      // Keep defaults.
    }
  }
  if (!coldEnabled) {
    return { enabled: false, hits: [], note: "Cold history recall is disabled (settings.memoryCold.enabled = false)." };
  }

  const dbPath = join(botDir, "bot.sqlite");
  if (!existsSync(dbPath)) return { enabled: true, hits: [], note: "No message database yet." };

  const since = params.since ? parseTimestampInput(params.since, "start") : undefined;
  if (params.since && since === undefined) {
    throw new Error(`Invalid since timestamp ${JSON.stringify(params.since)}`);
  }
  const until = params.until ? parseTimestampInput(params.until, "end") : undefined;
  if (params.until && until === undefined) {
    throw new Error(`Invalid until timestamp ${JSON.stringify(params.until)}`);
  }

  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
  try {
    const hasFts = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gw_messages_fts'").get();
    if (!hasFts) {
      return { enabled: false, hits: [], note: "Cold FTS5 index (gw_messages_fts) is not initialized." };
    }
    const store = new SqliteFtsColdStore(createReadOnlySql(db), { defaultLimit });
    const hits = await store.search({
      query: q,
      ...(since !== undefined ? { since } : {}),
      ...(until !== undefined ? { until } : {}),
      ...(params.place ? { place: params.place } : {}),
      ...(params.person ? { person: params.person } : {}),
      limit: params.limit ?? defaultLimit,
    });
    return { enabled: true, hits };
  } finally {
    db.close();
  }
}

/** Call the bot's local ControlServer socket/pipe (e.g. POST /memory/distill, GET /status, GET /context). */
export async function callBotControl<T = unknown>(botDir: string, method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const socketPath = botPaths(botDir).socket;
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const text = await new Promise<string>((resolve, reject) => {
    const req = request(
      {
        socketPath,
        method,
        path,
        headers: payload ? { "content-type": "application/json" } : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
  const parsed = JSON.parse(text) as { ok: boolean; result?: T; error?: string };
  if (!parsed.ok) throw new Error(parsed.error ?? "bot control request failed");
  return parsed.result as T;
}

export async function triggerDistill(botDir: string): Promise<DistillResult> {
  return callBotControl<DistillResult>(botDir, "POST", "/memory/distill", {});
}
