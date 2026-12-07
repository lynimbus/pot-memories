import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readDefinition } from "../src/bot/definition.ts";
import { listMemoryFiles, loadIndex } from "../src/bot/memory.ts";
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
import { agentRequests, type FakeModel, startFakeModel } from "./support/fake-model.ts";
import { ME, TestGateway, waitFor } from "./support/gateway.ts";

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
});
