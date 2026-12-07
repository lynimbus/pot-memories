import type { Sql } from "../core/sql.ts";

// Cold history read-only retrieval layer.
// Defines a minimal ColdMemoryStore interface so backends (e.g., sqlite-vec, Mem0) can be swapped later,
// and implements SqliteFtsColdStore over bot.sqlite's gw_messages using FTS5 trigram + triggers + LIKE fallback.

export interface ColdSearchQuery {
  /** Keyword or phrase to search for. */
  query: string;
  /** Include messages at or after this Unix ms timestamp. */
  since?: number;
  /** Include messages at or before this Unix ms timestamp. */
  until?: number;
  /** Filter by place address (or name substring when no ":" is present). */
  place?: string;
  /** Filter by person address (or name/real_name substring when no ":" is present). */
  person?: string;
  /** Maximum number of results to return. */
  limit?: number;
}

export interface ColdSearchHit {
  address: string;
  channel: string;
  place: string | null;
  placeName: string | null;
  thread: string | null;
  person: string | null;
  personName: string | null;
  fromMe: boolean;
  text: string;
  at: number;
  score: number;
}

export interface ColdMemoryStore {
  search(query: ColdSearchQuery): Promise<ColdSearchHit[]>;
}

const FTS_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS gw_messages_fts USING fts5(
  text,
  content='gw_messages',
  content_rowid='rowid',
  tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS gw_messages_fts_ai AFTER INSERT ON gw_messages BEGIN
  INSERT INTO gw_messages_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER IF NOT EXISTS gw_messages_fts_ad AFTER DELETE ON gw_messages BEGIN
  INSERT INTO gw_messages_fts(gw_messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;
CREATE TRIGGER IF NOT EXISTS gw_messages_fts_au AFTER UPDATE OF text ON gw_messages BEGIN
  INSERT INTO gw_messages_fts(gw_messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  INSERT INTO gw_messages_fts(rowid, text) VALUES (new.rowid, new.text);
END;
`;

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const DECAY_WINDOW_MS = 30 * 86_400_000;

type SqlParam = string | number | null;

interface RawHitRow {
  address: string;
  channel: string;
  place: string | null;
  place_name: string | null;
  thread: string | null;
  person: string | null;
  person_name: string | null;
  from_me: number;
  text: string;
  at: number;
  score: number;
}

export class SqliteFtsColdStore implements ColdMemoryStore {
  readonly #sql: Sql;
  readonly #now: () => number;
  readonly #defaultLimit: number;

  constructor(sql: Sql, options: { now?: () => number; defaultLimit?: number } = {}) {
    this.#sql = sql;
    this.#now = options.now ?? (() => Date.now());
    this.#defaultLimit = options.defaultLimit ?? DEFAULT_LIMIT;
  }

  /**
   * Create the FTS5 external-content table and sync triggers, and idempotently rebuild once for existing rows
   * using bot_state.memory_fts_ready.
   */
  async init(): Promise<void> {
    await this.#sql.transaction(async (tx) => {
      await tx.exec(FTS_SCHEMA);
      const ready = await tx.get<{ value: string }>("SELECT value FROM bot_state WHERE key = 'memory_fts_ready'");
      if (ready?.value !== "1") {
        await tx.exec("INSERT INTO gw_messages_fts(gw_messages_fts) VALUES ('rebuild');");
        await tx.run("INSERT INTO bot_state (key, value) VALUES ('memory_fts_ready', '1') ON CONFLICT (key) DO UPDATE SET value = excluded.value");
      }
    });
  }

  async search(query: ColdSearchQuery): Promise<ColdSearchHit[]> {
    const trimmed = query.query.trim();
    if (!trimmed) return [];
    const limit = clampLimit(query.limit ?? this.#defaultLimit);
    const terms = trimmed.split(/\s+/).filter(Boolean);
    const ftsTerms = terms.filter((term) => [...term].length >= 3);
    const shortTerms = terms.filter((term) => [...term].length < 3);

    const where: string[] = ["m.deleted_at IS NULL"];
    const filterParams: SqlParam[] = [];
    if (query.since !== undefined) {
      where.push("m.at >= ?");
      filterParams.push(query.since);
    }
    if (query.until !== undefined) {
      where.push("m.at <= ?");
      filterParams.push(query.until);
    }
    if (query.place !== undefined && query.place.trim() !== "") {
      const place = query.place.trim();
      if (place.includes(":")) {
        where.push("m.place = ?");
        filterParams.push(place);
      } else {
        where.push("(m.place = ? OR pl.name LIKE ? ESCAPE '\\')");
        filterParams.push(place, `%${escapeLike(place)}%`);
      }
    }
    if (query.person !== undefined && query.person.trim() !== "") {
      const person = query.person.trim();
      if (person.includes(":")) {
        where.push("m.person = ?");
        filterParams.push(person);
      } else {
        const pattern = `%${escapeLike(person)}%`;
        where.push("(m.person = ? OR p.name LIKE ? ESCAPE '\\' OR p.real_name LIKE ? ESCAPE '\\')");
        filterParams.push(person, pattern, pattern);
      }
    }

    if (ftsTerms.length > 0) {
      // Trigram FTS5 treats <3 char terms inside MATCH as empty wildcards, so short terms are verified with LIKE.
      const matchExpr = ftsTerms.map((term) => `"${term.replace(/"/g, '""')}"`).join(" ");
      for (const term of shortTerms) {
        where.push("m.text LIKE ? ESCAPE '\\'");
        filterParams.push(`%${escapeLike(term)}%`);
      }
      const rows = await this.#sql.all<RawHitRow>(
        `SELECT m.address, m.channel, m.place, pl.name AS place_name, m.thread, m.person, p.name AS person_name,
                m.from_me, m.text, m.at,
                (-bm25(gw_messages_fts)) * (1.0 / (1.0 + max(0.0, (? - m.at) / ${DECAY_WINDOW_MS}.0))) AS score
         FROM gw_messages_fts
         JOIN gw_messages m ON m.rowid = gw_messages_fts.rowid
         LEFT JOIN gw_places pl ON pl.address = m.place
         LEFT JOIN gw_people p ON p.address = m.person
         WHERE gw_messages_fts MATCH ? AND ${where.join(" AND ")}
         ORDER BY score DESC, m.at DESC, m.rowid DESC
         LIMIT ?`,
        this.#now(),
        matchExpr,
        ...filterParams,
        limit,
      );
      return rows.map(toHit);
    }

    // 1-2 char queries cannot produce trigrams: fall back to reverse-chronological LIKE with LIMIT.
    for (const term of terms) {
      where.push("m.text LIKE ? ESCAPE '\\'");
      filterParams.push(`%${escapeLike(term)}%`);
    }
    const rows = await this.#sql.all<RawHitRow>(
      `SELECT m.address, m.channel, m.place, pl.name AS place_name, m.thread, m.person, p.name AS person_name,
              m.from_me, m.text, m.at, 0.0 AS score
       FROM gw_messages m
       LEFT JOIN gw_places pl ON pl.address = m.place
       LEFT JOIN gw_people p ON p.address = m.person
       WHERE ${where.join(" AND ")}
       ORDER BY m.at DESC, m.rowid DESC
       LIMIT ?`,
      ...filterParams,
      limit,
    );
    return rows.map(toHit);
  }
}

function clampLimit(limit: number): number {
  if (!Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(MAX_LIMIT, Math.floor(limit)));
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function toHit(row: RawHitRow): ColdSearchHit {
  return {
    address: row.address,
    channel: row.channel,
    place: row.place,
    placeName: row.place_name,
    thread: row.thread,
    person: row.person,
    personName: row.person_name,
    fromMe: row.from_me === 1,
    text: row.text,
    at: row.at,
    score: row.score,
  };
}
