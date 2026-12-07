import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, describe, expect, it } from "vitest";
import { readDefinition } from "../src/bot/definition.ts";
import { listMemoryFiles, loadIndex } from "../src/bot/memory.ts";
import { SqliteFtsColdStore } from "../src/memory/cold.ts";
import {
  atomicWriteFile,
  enforceBudget,
  type HotMemoryOptions,
  loadHotMemory,
  mergeRolling,
  parseRollingSections,
  PROFILE_FILE,
  PROFILE_MAX_CHARS,
  PROFILE_MAX_LINES,
  profilePath,
  pruneRolling,
  ROLLING_DAYS,
  ROLLING_FILE,
  ROLLING_MAX_CHARS,
  ROLLING_MAX_LINES,
  rollingPath,
} from "../src/memory/hot.ts";
import { parseTimestampInput } from "../src/memory/tool.ts";
import { agentRequests, coworker, type FakeModel, type FakeReply, type FakeRequest, isChild, startFakeModel } from "./support/fake-model.ts";
import { ME, TestGateway, waitFor } from "./support/gateway.ts";

const DAY_MS = 86_400_000;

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

  it("enforces hot-layer char/line budgets, atomic writes, and 7-day rolling window pruning", async () => {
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
    for (let d = 1; d <= ROLLING_DAYS; d++) {
      const day = `2026-12-0${d}`;
      hugeDay[day] = Array.from({ length: 25 }, (_, i) => `Entry ${d}-${i}: ${"y".repeat(35)}`);
    }
    const capped = mergeRolling("", hugeDay, { now });
    expect(capped.length).toBeLessThanOrEqual(ROLLING_MAX_CHARS);
    expect(capped.split("\n").length).toBeLessThanOrEqual(ROLLING_MAX_LINES);
    expect(capped).toContain("## 2026-12-07");

    await atomicWriteFile(profilePath(folders.shared), longProfile);
    await atomicWriteFile(rollingPath(folders.own), capped);
    expect(readdirSync(folders.shared).some((f) => f.includes(".tmp-"))).toBe(false);
    const opts: HotMemoryOptions = {};
    const loaded = await loadHotMemory(folders, opts, now);
    expect(loaded.profile.length).toBeLessThanOrEqual(PROFILE_MAX_CHARS);
    expect(loaded.rolling.length).toBeLessThanOrEqual(ROLLING_MAX_CHARS);
    expect(await loadHotMemory(folders, { enabled: false }, now)).toEqual({ profile: "", rolling: "" });
    expect(pruneRolling("## 2026-12-07\n", { now })).toBe("");
  });

  it("validates backward-compatible bot.json settings for memoryHot", () => {
    const folders = makeFolders();
    const file = join(folders.root, "bot.json");
    writeFileSync(file, JSON.stringify({ name: "TestBot", channels: [] }));
    expect(readDefinition(file).definition.settings.memoryHot).toEqual({});

    writeFileSync(
      file,
      JSON.stringify({
        name: "TestBot",
        channels: [],
        settings: { memoryHot: { enabled: true, profileMaxChars: 2000 } },
      }),
    );
    expect(readDefinition(file).definition.settings.memoryHot.profileMaxChars).toBe(2000);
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
      await store.init();
      expect((await sql.get<{ value: string }>("SELECT value FROM bot_state WHERE key = 'memory_fts_ready'"))?.value).toBe("1");
      expect((await store.search({ query: "生产环境" })).map((h) => h.address)).toEqual(["m2", "m1"]);
      expect((await store.search({ query: "typescript" })).map((h) => h.address)).toEqual(["m1"]);
      expect((await store.search({ query: "茶", limit: 5 })).map((h) => h.address)).toEqual(["m4"]);
      expect(await store.search({ query: "生产环境 ZZ" })).toEqual([]);
      expect((await store.search({ query: "生产环境", person: "alice" })).map((h) => h.address)).toEqual(["m1"]);
      expect((await store.search({ query: "生产环境", since: now - 5 * DAY_MS })).map((h) => h.address)).toEqual(["m2"]);
      expect((await store.search({ query: "生产环境", until: now - 10 * DAY_MS })).map((h) => h.address)).toEqual(["m1"]);
      expect((await store.search({ query: "茶", place: "tea-room" })).map((h) => h.address)).toEqual(["m4"]);
      expect((await store.search({ query: "生产环境", limit: 1 })).map((h) => h.address)).toEqual(["m2"]);
      expect(parseTimestampInput("2026-12-01", "start")).toBe(new Date(2026, 11, 1, 0, 0, 0, 0).getTime());
    } finally {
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

  it("injects hot layers into pinned remembered section, keeps prompt byte-identical in-page, and syncs after turn-page", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model, longPromptCache: true });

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

    writeFileSync(profilePath(sharedMem), "# Shared Profile\n- Updated user profile\n");
    writeFileSync(rollingPath(ownMem), "## 2026-12-07\n- Updated rolling memory\n");
    gateway.say("general", "alice", `@${ME} still same page`);
    await waitFor(() => gateway.sent().length === 2, { what: "second reply" });
    expect(agentRequests(model).at(-1)!.system).toBe(req1.system);

    expect((await gateway.run(["turn-page", "--note", "refresh memory"])).status).toBe(0);
    gateway.say("general", "alice", `@${ME} new page`);
    await waitFor(() => gateway.sent().length === 3, { what: "third reply" });
    const req3 = agentRequests(model).at(-1)!;
    expect(req3.system).toContain("Updated user profile");
    expect(req3.system).toContain("Updated rolling memory");
    expect(readFileSync(profilePath(sharedMem), "utf8")).toContain("Updated user profile");
  });

  it("exposes native recall tool to both main and child agents", async () => {
    const script = (request: FakeRequest): FakeReply => {
      const last = request.messages.at(-1)!;
      if (isChild(request)) {
        if (last.role === "user") return { call: { name: "recall", arguments: { query: "部署架构" } } };
        if (last.role === "tool") return { text: `child saw: ${last.content}` };
        return { text: "done" };
      }
      if (last.role === "user" && last.content.includes("ask-recall")) return { call: { name: "recall", arguments: { query: "部署架构" } } };
      if (last.role === "user" && last.content.includes("ask-child")) return { call: { name: "task", arguments: { action: "start", title: "history", brief: "recall 部署架构" } } };
      if (last.role === "tool" && request.messages.at(-2)?.toolCalls?.[0] === "recall") {
        return { call: { name: "send", arguments: { to: "test:#general", text: `found: ${last.content.split("\n")[0]}` } } };
      }
      return coworker(request);
    };
    model = await startFakeModel(script);
    gateway = new TestGateway({ model });
    await gateway.start();

    gateway.say("general", "alice", `@${ME} 记录一下部署架构使用 NixOS`);
    await waitFor(() => gateway.sent().length === 1, { what: "first ack" });
    gateway.say("general", "alice", `@${ME} ask-recall`);
    await waitFor(() => gateway.sent().length === 2, { what: "recall reply" });
    expect(gateway.sent()[1]!.text).toContain("found: Found 1 message");
    gateway.say("general", "alice", `@${ME} ask-child`);
    await waitFor(() => model.requests.some((r) => isChild(r) && r.messages.some((m) => m.role === "tool" && m.content.includes("NixOS"))), {
      what: "child recall result",
    });
  });
});
