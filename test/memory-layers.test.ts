import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AssistantMessage, Models } from "@earendil-works/pi-ai";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, describe, expect, it } from "vitest";
import type { MemoryNote } from "../src/agent/memory.ts";
import { readDefinition } from "../src/bot/definition.ts";
import { listMemoryFiles, loadIndex } from "../src/bot/memory.ts";
import { SqliteFtsColdStore } from "../src/memory/cold.ts";
import {
  countPendingDistillMessages,
  distillOnce,
  DistillScheduler,
  parseDistillOutput,
  readDistillState,
} from "../src/memory/distill.ts";
import {
  enforceBudget,
  loadHotMemory,
  mergeRolling,
  parseRollingSections,
  PROFILE_FILE,
  PROFILE_MAX_CHARS,
  PROFILE_MAX_LINES,
  profilePath,
  pruneRolling,
  ROLLING_FILE,
  ROLLING_MAX_CHARS,
  ROLLING_MAX_LINES,
  rollingPath,
} from "../src/memory/hot.ts";
import { parseTimestampInput } from "../src/memory/tool.ts";
import { agentRequests, coworker, type FakeModel, type FakeReply, type FakeRequest, isChild, startFakeModel, wakes } from "./support/fake-model.ts";
import { ME, pause, TestGateway, waitFor } from "./support/gateway.ts";

const DAY_MS = 86_400_000;

function createStubModels(
  responder: (args: { model: unknown; context: unknown; options: { cacheRetention?: string } | undefined }) => Promise<string> | string,
): Models {
  const fakeModel = {
    id: "mini",
    name: "mini",
    provider: "fake",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:0/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_000,
    maxTokens: 2_000,
  };
  return {
    getModel: (provider: string, id: string) => (provider === "fake" && id === "mini" ? fakeModel : undefined),
    refresh: async () => ({ errors: new Map() }),
    completeSimple: async (model: unknown, context: unknown, options?: { cacheRetention?: string }) => {
      const text = await responder({ model, context, options });
      return {
        role: "assistant",
        content: [{ type: "text", text }],
        api: "openai-completions",
        provider: "fake",
        model: "mini",
        usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: Date.now(),
      } satisfies AssistantMessage;
    },
  } as unknown as Models;
}

function seedLegacyMessagesDb(file: string): void {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE bot_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE gw_places (address TEXT PRIMARY KEY, channel TEXT NOT NULL, name TEXT, kind TEXT NOT NULL, updated_at INTEGER NOT NULL, description TEXT);
    CREATE TABLE gw_people (address TEXT PRIMARY KEY, channel TEXT NOT NULL, name TEXT, real_name TEXT, updated_at INTEGER NOT NULL, bot INTEGER);
    CREATE TABLE gw_messages (
      address TEXT PRIMARY KEY, channel TEXT NOT NULL, place TEXT, thread TEXT, person TEXT,
      from_me INTEGER NOT NULL DEFAULT 0, mentions_me INTEGER NOT NULL DEFAULT 0, text TEXT NOT NULL DEFAULT '',
      mentions TEXT, files TEXT, at INTEGER NOT NULL, edited_at INTEGER, deleted_at INTEGER,
      send_id TEXT, raw TEXT, reply_to TEXT, also_in_place INTEGER NOT NULL DEFAULT 0
    );
  `);
  db.close();
}

describe("memory layers parts", () => {
  let tmp: string | undefined;
  afterEach(() => {
    if (tmp) {
      rmSync(tmp, { recursive: true, force: true });
      tmp = undefined;
    }
  });

  const makeFolders = () => {
    tmp = mkdtempSync(join(tmpdir(), "pots-mem-layers-"));
    const own = join(tmp, "bot", "memory");
    const shared = join(tmp, "shared", "memory");
    mkdirSync(own, { recursive: true });
    mkdirSync(shared, { recursive: true });
    return { own, shared, root: tmp };
  };

  it("excludes profile.md and rolling-7d.md from loadIndex and listMemoryFiles", async () => {
    const folders = makeFolders();
    writeFileSync(profilePath(folders.shared), "# User Profile\n- Speaks Chinese and English\n");
    writeFileSync(rollingPath(folders.own), "## 2026-12-07\n- Deployed NixOS flake\n");
    writeFileSync(join(folders.own, "fact.md"), "---\nname: fact\ndescription: A normal memory\n---\n\nNormal fact.\n");
    writeFileSync(join(folders.shared, "shared-fact.md"), "---\nname: shared-fact\ndescription: Shared fact\n---\n\nShared.\n");

    const ownIdx = await loadIndex(folders.own);
    const sharedIdx = await loadIndex(folders.shared);
    expect(ownIdx.unlisted).toEqual(["fact.md"]);
    expect(ownIdx.unlisted).not.toContain(ROLLING_FILE);
    expect(sharedIdx.unlisted).toEqual(["shared-fact.md"]);
    expect(sharedIdx.unlisted).not.toContain(PROFILE_FILE);

    const listed = await listMemoryFiles(folders);
    expect(listed).toContain("fact.md");
    expect(listed).toContain("shared-fact.md");
    expect(listed).not.toContain(PROFILE_FILE);
    expect(listed).not.toContain(ROLLING_FILE);
  });

  it("enforces hot-layer char/line budgets and prunes rolling-7d.md to 7 days descending", async () => {
    const folders = makeFolders();
    const longProfile = Array.from({ length: 120 }, (_, i) => `- Line ${i + 1}: ${"x".repeat(40)}`).join("\n");
    const budgetedProfile = enforceBudget(longProfile, PROFILE_MAX_CHARS, PROFILE_MAX_LINES);
    expect(budgetedProfile.length).toBeLessThanOrEqual(PROFILE_MAX_CHARS);
    expect(budgetedProfile.split("\n").length).toBeLessThanOrEqual(PROFILE_MAX_LINES);

    const now = new Date(2026, 11, 7, 12, 0, 0);
    const merged = mergeRolling(
      "## 2026-11-29\n- Too old (dropped)\n\n## 2026-12-01\n- Boundary day 7\n\n## 2026-12-06\n- Existing item\n",
      {
        "2026-12-07": ["New today item", "Second today item"],
        "2026-12-06": ["Existing item", "Added yesterday item"],
        "2026-11-30": ["Day 8 should drop"],
      },
      { now },
    );
    expect(merged).not.toContain("2026-11-29");
    expect(merged).not.toContain("2026-11-30");
    expect(merged).toContain("## 2026-12-01");
    expect([...parseRollingSections(merged).keys()]).toEqual(["2026-12-07", "2026-12-06", "2026-12-01"]);
    expect(merged.match(/- Existing item/g)).toHaveLength(1);

    const hugeDay: Record<string, string[]> = {};
    for (let d = 1; d <= 7; d++) {
      const day = `2026-12-0${d}`;
      hugeDay[day] = Array.from({ length: 25 }, (_, i) => `Entry ${d}-${i}: ${"y".repeat(35)}`);
    }
    const capped = mergeRolling("", hugeDay, { now });
    expect(capped.length).toBeLessThanOrEqual(ROLLING_MAX_CHARS);
    expect(capped.split("\n").length).toBeLessThanOrEqual(ROLLING_MAX_LINES);
    expect(capped).toContain("## 2026-12-07");

    writeFileSync(profilePath(folders.shared), longProfile);
    writeFileSync(rollingPath(folders.own), capped);
    const loaded = await loadHotMemory(folders, {}, now);
    expect(loaded.profile.length).toBeLessThanOrEqual(PROFILE_MAX_CHARS);
    expect(loaded.rolling.length).toBeLessThanOrEqual(ROLLING_MAX_CHARS);
    expect(await loadHotMemory(folders, { enabled: false }, now)).toEqual({ profile: "", rolling: "" });
    expect(pruneRolling("## 2026-12-07\n", { now })).toBe("");
  });

  it("validates backward-compatible bot.json settings for memoryHot, memoryDistill, memoryCold", () => {
    const folders = makeFolders();
    const file = join(folders.root, "bot.json");
    writeFileSync(
      file,
      JSON.stringify({
        name: "TestBot",
        channels: [],
      }),
    );
    const legacy = readDefinition(file).definition;
    expect(legacy.settings.memoryHot).toEqual({});
    expect(legacy.settings.memoryDistill).toEqual({});
    expect(legacy.settings.memoryCold).toEqual({});

    writeFileSync(
      file,
      JSON.stringify({
        name: "TestBot",
        channels: [],
        settings: {
          memoryHot: { enabled: true, profileMaxChars: 2000 },
          memoryDistill: { enabled: true, model: "openai/gpt-5-mini", intervalHours: 12, minMessages: 5, autoSchedule: false },
          memoryCold: { enabled: true, defaultLimit: 15 },
        },
      }),
    );
    const modern = readDefinition(file).definition;
    expect(modern.settings.memoryHot.profileMaxChars).toBe(2000);
    expect(modern.settings.memoryDistill).toEqual({ enabled: true, model: "openai/gpt-5-mini", intervalHours: 12, minMessages: 5, autoSchedule: false });
    expect(modern.settings.memoryCold).toEqual({ enabled: true, defaultLimit: 15 });
  });

  it("supports FTS5 trigram trigger sync, CJK/English & short-query LIKE fallback, deleted filtering, filters, and idempotent backfill", async () => {
    const folders = makeFolders();
    const dbFile = join(folders.root, "bot.sqlite");
    seedLegacyMessagesDb(dbFile);

    const raw = new DatabaseSync(dbFile);
    const now = Date.UTC(2026, 11, 7, 12, 0, 0);
    raw.prepare("INSERT INTO gw_places VALUES (?, ?, ?, ?, ?, ?)").run("test:#ops", "test", "ops", "channel", now, null);
    raw.prepare("INSERT INTO gw_places VALUES (?, ?, ?, ?, ?, ?)").run("test:#tea", "test", "tea-room", "channel", now, null);
    raw.prepare("INSERT INTO gw_people VALUES (?, ?, ?, ?, ?, ?)").run("test:@alice", "test", "alice", "Alice", now, 0);
    raw.prepare("INSERT INTO gw_people VALUES (?, ?, ?, ?, ?, ?)").run("test:@bob", "test", "bob", "Bob", now, 0);
    raw.prepare("INSERT INTO gw_messages (address, channel, place, person, text, at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "m1", "test", "test:#ops", "test:@alice", "去年已经部署生产环境并配置 TypeScript 构建", now - 40 * DAY_MS, null,
    );
    raw.prepare("INSERT INTO gw_messages (address, channel, place, person, text, at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "m2", "test", "test:#ops", "test:@bob", "今天更新生产环境监控告警", now - DAY_MS, null,
    );
    raw.prepare("INSERT INTO gw_messages (address, channel, place, person, text, at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "m3", "test", "test:#ops", "test:@alice", "已删除的生产环境密钥日志", now - 1_000, now,
    );
    raw.prepare("INSERT INTO gw_messages (address, channel, place, person, text, at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "m4", "test", "test:#tea", "test:@alice", "我喜欢喝龙井茶和乌龙茶", now - 2 * DAY_MS, null,
    );
    raw.close();

    const sql = await openNodeSqliteDatabase(dbFile);
    try {
      const store = new SqliteFtsColdStore(sql, { now: () => now });
      await store.init();
      // Idempotent second init should not error or duplicate index rows.
      await store.init();
      const ready = await sql.get<{ value: string }>("SELECT value FROM bot_state WHERE key = 'memory_fts_ready'");
      expect(ready?.value).toBe("1");

      // Chinese >=3 chars via FTS5 trigram, time-decay prefers newer m2 over older m1, deleted m3 excluded.
      const zhHits = await store.search({ query: "生产环境" });
      expect(zhHits.map((h) => h.address)).toEqual(["m2", "m1"]);

      // English >=3 chars case-insensitive trigram.
      const enHits = await store.search({ query: "typescript" });
      expect(enHits.map((h) => h.address)).toEqual(["m1"]);

      // Short 1-2 char fallback via LIKE ordered reverse-chronologically.
      const shortHits = await store.search({ query: "茶", limit: 5 });
      expect(shortHits.map((h) => h.address)).toEqual(["m4"]);

      // Mixed long + short terms: short term must still be verified (non-matching short term yields []).
      expect(await store.search({ query: "生产环境 ZZ" })).toEqual([]);

      // Place, person, since, until, limit filters.
      expect((await store.search({ query: "生产环境", person: "alice" })).map((h) => h.address)).toEqual(["m1"]);
      expect((await store.search({ query: "生产环境", since: now - 5 * DAY_MS })).map((h) => h.address)).toEqual(["m2"]);
      expect((await store.search({ query: "生产环境", until: now - 10 * DAY_MS })).map((h) => h.address)).toEqual(["m1"]);
      expect((await store.search({ query: "茶", place: "tea-room" })).map((h) => h.address)).toEqual(["m4"]);
      expect((await store.search({ query: "生产环境", limit: 1 })).map((h) => h.address)).toEqual(["m2"]);

      // Triggers: INSERT, UPDATE text, DELETE sync automatically without rebuild.
      await sql.run(
        "INSERT INTO gw_messages (address, channel, place, person, text, at) VALUES (?, ?, ?, ?, ?, ?)",
        "m5", "test", "test:#ops", "test:@bob", "新增测试向量检索接口", now,
      );
      expect((await store.search({ query: "向量检索" })).map((h) => h.address)).toEqual(["m5"]);

      await sql.run("UPDATE gw_messages SET text = ? WHERE address = ?", "改为混合检索方案", "m5");
      expect(await store.search({ query: "向量检索" })).toEqual([]);
      expect((await store.search({ query: "混合检索" })).map((h) => h.address)).toEqual(["m5"]);

      await sql.run("DELETE FROM gw_messages WHERE address = ?", "m5");
      expect(await store.search({ query: "混合检索" })).toEqual([]);

      expect(parseTimestampInput("2026-12-01", "start")).toBe(new Date(2026, 11, 1, 0, 0, 0, 0).getTime());
      expect(parseTimestampInput("2026-12-01", "end")).toBe(new Date(2026, 11, 1, 23, 59, 59, 999).getTime());
    } finally {
      await sql.close();
    }
  });

  it("distills incrementally with cursor idempotency, strict JSON validation, and zero dirty writes on failure", async () => {
    const folders = makeFolders();
    const dbFile = join(folders.root, "bot.sqlite");
    seedLegacyMessagesDb(dbFile);
    const sql = await openNodeSqliteDatabase(dbFile);

    const t0 = Date.UTC(2026, 11, 7, 10, 0, 0);
    await sql.run("INSERT INTO gw_messages (address, channel, place, person, text, at) VALUES (?, ?, ?, ?, ?, ?)", "m1", "test", "test:#gen", "test:@alice", "记住我喜欢用 NixOS", t0);
    await sql.run("INSERT INTO gw_messages (address, channel, place, person, text, at) VALUES (?, ?, ?, ?, ?, ?)", "m2", "test", "test:#gen", "test:@alice", "今天完成了三层记忆改造", t0 + 1000);
    await sql.run("INSERT INTO gw_messages (address, channel, place, person, text, at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?)", "m3", "test", "test:#gen", "test:@alice", "已删除的消息不应被提炼", t0 + 2000, t0 + 3000);

    let mode: "ok" | "bad-json" = "ok";
    const seenRetentions: (string | undefined)[] = [];
    const seenPrompts: string[] = [];
    const models = createStubModels(({ context, options }) => {
      seenRetentions.push(options?.cacheRetention);
      const userText = ((context as { messages: { content: string }[] }).messages[0]?.content ?? "");
      seenPrompts.push(userText);
      if (mode === "bad-json") return "sorry not json {{{";
      return JSON.stringify({
        rollingByDate: { "2026-12-07": ["完成了三层记忆改造"] },
        profileReplace: "# Profile\n- Prefers NixOS\n",
      });
    });

    const notes: MemoryNote[] = [];
    try {
      const first = await distillOnce({
        sql,
        models,
        modelName: "fake/mini",
        folders,
        onNote: (n) => notes.push(n),
        now: () => t0 + 5_000,
      });
      expect(first.ran).toBe(true);
      expect(first.processed).toBe(2);
      expect(first.cursor).toBe(2);
      expect(seenRetentions).toEqual(["short"]);
      expect(seenPrompts[0]).not.toContain("已删除的消息不应被提炼");
      expect(readFileSync(profilePath(folders.shared), "utf8")).toBe("# Profile\n- Prefers NixOS\n");
      expect(readFileSync(rollingPath(folders.own), "utf8")).toContain("## 2026-12-07\n- 完成了三层记忆改造");
      expect(readdirSync(folders.own).some((f) => f.includes(".tmp-"))).toBe(false);
      expect(notes).toHaveLength(1);
      expect(notes[0]!.source).toBe("distill");

      // Idempotent repeat: no new messages -> does not call model again.
      const second = await distillOnce({ sql, models, modelName: "fake/mini", folders, now: () => t0 + 6_000 });
      expect(second.ran).toBe(false);
      expect(second.processed).toBe(0);
      expect(seenPrompts).toHaveLength(1);

      // Failure path: new message arrives, model returns invalid JSON -> throws, no dirty files, cursor unchanged.
      await sql.run("INSERT INTO gw_messages (address, channel, place, person, text, at) VALUES (?, ?, ?, ?, ?, ?)", "m4", "test", "test:#gen", "test:@alice", "明天开会", t0 + 10_000);
      mode = "bad-json";
      await expect(distillOnce({ sql, models, modelName: "fake/mini", folders, now: () => t0 + 11_000 })).rejects.toThrow(/invalid distillation JSON/);
      expect((await readDistillState(sql)).cursor).toBe(2);
      expect(readFileSync(rollingPath(folders.own), "utf8")).not.toContain("明天开会");
      expect(readdirSync(folders.own).some((f) => f.includes(".tmp-"))).toBe(false);
      expect(() => parseDistillOutput('{"rollingByDate": []}')).toThrow();
    } finally {
      await sql.close();
    }
  });

  it("runs in-process persistent catch-up distillation when intervalHours elapsed and minMessages reached", async () => {
    const folders = makeFolders();
    const dbFile = join(folders.root, "bot.sqlite");
    seedLegacyMessagesDb(dbFile);
    const sql = await openNodeSqliteDatabase(dbFile);

    const now = Date.UTC(2026, 11, 7, 15, 0, 0);
    // Simulate a previous distillation 25 hours ago (overdue for intervalHours = 24), with 2 new messages (minMessages = 2).
    await sql.run("INSERT INTO bot_state (key, value) VALUES ('memory_distill_at', ?)", String(now - 25 * 3_600_000));
    await sql.run("INSERT INTO bot_state (key, value) VALUES ('memory_distill_cursor', '0')");
    await sql.run("INSERT INTO gw_messages (address, channel, place, person, text, at) VALUES (?, ?, ?, ?, ?, ?)", "m1", "test", "test:#gen", "test:@alice", "第一条待提炼消息", now - 3_600_000);
    await sql.run("INSERT INTO gw_messages (address, channel, place, person, text, at) VALUES (?, ?, ?, ?, ?, ?)", "m2", "test", "test:#gen", "test:@alice", "第二条待提炼消息", now - 1_800_000);
    expect(await countPendingDistillMessages(sql, 0)).toBe(2);

    const models = createStubModels(() =>
      JSON.stringify({
        rollingByDate: { "2026-12-07": ["自动补跑提炼成功"] },
        profileReplace: null,
      }),
    );
    const notes: MemoryNote[] = [];
    const logs: string[] = [];
    const scheduler = new DistillScheduler({
      sql,
      models,
      folders,
      getConfig: () => ({
        enabled: true,
        autoMemory: true,
        model: "fake/mini",
        intervalHours: 24,
        minMessages: 2,
        autoSchedule: true,
        hot: {},
      }),
      onNote: (n) => notes.push(n),
      log: (msg) => logs.push(msg),
      now: () => now,
    });

    try {
      scheduler.start();
      await waitFor(() => notes.length === 1, { what: "persistent catch-up distill" });
      expect(readFileSync(rollingPath(folders.own), "utf8")).toContain("自动补跑提炼成功");
      const state = await readDistillState(sql);
      expect(state.cursor).toBe(2);
      expect(state.distilledAt).toBe(now);
      expect(logs).toContain("memory distill");
    } finally {
      await scheduler.stop();
      await sql.close();
    }
  });
});

describe("memory layers gateway", { timeout: 90_000 }, () => {
  let model: FakeModel;
  let gateway: TestGateway;

  afterEach(async () => {
    await gateway?.dispose();
    await model?.close();
    expect(gateway.output.filter((line) => /failed|unhandled|could not|no answer/i.test(String(line.message)))).toEqual([]);
  });

  const isDistillRequest = (request: FakeRequest) => request.system.startsWith("You distill recent chat logs");

  it("injects hot layers into pinned remembered section, keeps prompt byte-identical in-page, notifies via notes, and syncs after turn-page", async () => {
    const script = (request: FakeRequest): FakeReply => {
      if (isDistillRequest(request)) {
        return {
          text: JSON.stringify({
            rollingByDate: { "2026-12-07": ["Updated rolling bullet from distill"] },
            profileReplace: "# Shared Profile\n- Prefers concise answers and NixOS\n",
          }),
        };
      }
      return coworker(request);
    };
    model = await startFakeModel(script);
    gateway = new TestGateway({
      model,
      longPromptCache: true,
      settings: { memoryDistill: { enabled: true, model: "fake/coworker", intervalHours: 24, minMessages: 1, autoSchedule: false } },
    });

    const sharedMem = join(gateway.home, "memory");
    const ownMem = join(gateway.botDir, "memory");
    mkdirSync(sharedMem, { recursive: true });
    mkdirSync(ownMem, { recursive: true });
    writeFileSync(profilePath(sharedMem), "# Shared Profile\n- Initial user profile\n");
    writeFileSync(rollingPath(ownMem), "## 2026-12-07\n- Initial rolling memory\n");

    await gateway.start();
    gateway.say("general", "alice", `@${ME} hello first page`);
    await waitFor(() => gateway.sent().length === 1, { what: "first reply" });

    const req1 = agentRequests(model).at(-1)!;
    expect(req1.system).toContain("Initial user profile");
    expect(req1.system).toContain("Initial rolling memory");

    // Manual CLI trigger runs distillation with short cache retention and updates disk atomically.
    const cli = await gateway.run(["memory", "distill"]);
    expect(cli.status).toBe(0);
    const cliOut = JSON.parse(cli.stdout) as { ran: boolean; processed: number; written: string[] };
    expect(cliOut.ran).toBe(true);
    expect(cliOut.processed).toBeGreaterThanOrEqual(1);
    expect(readFileSync(profilePath(sharedMem), "utf8")).toContain("Prefers concise answers and NixOS");
    expect(readFileSync(rollingPath(ownMem), "utf8")).toContain("Updated rolling bullet from distill");

    const distillReq = model.requests.find(isDistillRequest)!;
    expect(distillReq.cacheRetention).toBeUndefined();

    // Next wake in the SAME page must keep system prompt byte-for-byte identical, and deliver the notes hint.
    gateway.say("general", "alice", `@${ME} still same page`);
    await waitFor(() => gateway.sent().length === 2, { what: "second reply" });
    const req2 = agentRequests(model).at(-1)!;
    expect(req2.system).toBe(req1.system);
    expect(wakes(model).at(-1)!).toContain("Background memory distillation updated");

    // After turn-page, the new page loads the latest hot layers.
    expect((await gateway.run(["turn-page", "--note", "refresh memory"])).status).toBe(0);
    gateway.say("general", "alice", `@${ME} new page`);
    await waitFor(() => gateway.sent().length === 3, { what: "third reply" });
    const req3 = agentRequests(model).at(-1)!;
    expect(req3.system).not.toBe(req1.system);
    expect(req3.system).toContain("Prefers concise answers and NixOS");
    expect(req3.system).toContain("Updated rolling bullet from distill");
  });

  it("exposes native recall tool to both main and child agents, and auto-runs catch-up distillation on restart", async () => {
    const script = (request: FakeRequest): FakeReply => {
      if (isDistillRequest(request)) {
        return {
          text: JSON.stringify({
            rollingByDate: { "2026-12-07": ["Caught up after restart"] },
            profileReplace: null,
          }),
        };
      }
      const last = request.messages.at(-1)!;
      if (isChild(request)) {
        if (last.role === "user") return { call: { name: "recall", arguments: { query: "部署架构" } } };
        if (last.role === "tool") return { text: `child saw: ${last.content}` };
        return { text: "done" };
      }
      if (last.role === "user" && last.content.includes("ask-recall")) {
        return { call: { name: "recall", arguments: { query: "部署架构" } } };
      }
      if (last.role === "user" && last.content.includes("ask-child")) {
        return { call: { name: "task", arguments: { action: "start", title: "history", brief: "recall 部署架构" } } };
      }
      if (last.role === "tool" && request.messages.at(-2)?.toolCalls?.[0] === "recall") {
        return { call: { name: "send", arguments: { to: "test:#general", text: `found: ${last.content.split("\n")[0]}` } } };
      }
      return coworker(request);
    };
    model = await startFakeModel(script);
    gateway = new TestGateway({
      model,
      settings: { memoryDistill: { enabled: true, model: "fake/coworker", intervalHours: 24, minMessages: 2, autoSchedule: true } },
    });
    await gateway.start();

    gateway.say("general", "alice", `@${ME} 记录一下部署架构使用 NixOS`);
    await waitFor(() => gateway.sent().length === 1, { what: "first ack" });

    gateway.say("general", "alice", `@${ME} ask-recall`);
    await waitFor(() => gateway.sent().length === 2, { what: "recall reply" });
    expect(gateway.sent()[1]!.text).toContain("found: Found 1 message");
    const mainReq = agentRequests(model).find((r) => !isChild(r))!;
    expect(mainReq.tools).toContain("recall");
    expect(mainReq.system).toContain("Use recall to search older message history");

    gateway.say("general", "alice", `@${ME} ask-child`);
    await waitFor(() => model.requests.some((r) => isChild(r) && r.messages.some((m) => m.role === "tool" && m.content.includes("NixOS"))), {
      what: "child recall result",
    });

    // Restart with overdue memory_distill_at and >= 2 messages -> persistent catch-up runs without systemd.
    await gateway.stop();
    const db = new DatabaseSync(join(gateway.botDir, "bot.sqlite"));
    db.prepare("INSERT INTO bot_state (key, value) VALUES ('memory_distill_at', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(
      String(Date.now() - 25 * 3_600_000),
    );
    db.prepare("INSERT INTO bot_state (key, value) VALUES ('memory_distill_cursor', '0') ON CONFLICT (key) DO UPDATE SET value = excluded.value").run();
    db.close();

    await gateway.start();
    await waitFor(() => existsSync(rollingPath(join(gateway.botDir, "memory"))), { what: "catch-up rolling-7d.md after restart" });
    expect(readFileSync(rollingPath(join(gateway.botDir, "memory")), "utf8")).toContain("Caught up after restart");
    await pause(300);
  });
});
