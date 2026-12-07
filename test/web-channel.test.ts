import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { loadChannel } from "../src/channels/load.ts";
import { ensureWebToken, webSecretFile } from "../src/channels/web/auth.ts";
import type { ChannelAdapter, ChannelSink } from "../src/core/channel.ts";
import { SqliteFtsColdStore } from "../src/memory/cold.ts";
import { profilePath, rollingPath } from "../src/memory/hot.ts";
import { PageHost } from "../src/pages/host.ts";
import { type FakeModel, type FakeReply, startFakeModel } from "./support/fake-model.ts";
import { BOT, CHANNEL, TestGateway, waitFor } from "./support/gateway.ts";

interface HttpRes {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  raw: Buffer;
}

function httpCall(
  port: number,
  method: string,
  path: string,
  options: { headers?: Record<string, string>; body?: string | Buffer } = {},
): Promise<HttpRes> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers: options.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: raw.toString("utf8"),
            raw,
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.end(options.body);
    else req.end();
  });
}

function connectWs(url: string, headers: Record<string, string> = {}): Promise<{ ws: WebSocket; messages: Record<string, unknown>[] }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const messages: Record<string, unknown>[] = [];
    ws.on("message", (data) => {
      messages.push(JSON.parse(data.toString("utf8")) as Record<string, unknown>);
    });
    const onError = (err: Error) => reject(err);
    ws.once("error", onError);
    ws.once("open", () => {
      ws.off("error", onError);
      resolve({ ws, messages });
    });
  });
}

function expectWsRejected(url: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    let settled = false;
    ws.once("unexpected-response", (_req, res) => {
      settled = true;
      res.resume();
      ws.terminate();
      resolve(res.statusCode ?? 0);
    });
    ws.once("open", () => {
      if (!settled) {
        settled = true;
        ws.close();
        reject(new Error("expected WebSocket upgrade to be rejected, but it opened"));
      }
    });
    ws.once("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}



describe("web channel adapter & local security", () => {
  let root: string | undefined;
  let host: PageHost | undefined;
  let adapter: ChannelAdapter | undefined;

  afterEach(async () => {
    await adapter?.stop().catch(() => {});
    adapter = undefined;
    await host?.stop().catch(() => {});
    host = undefined;
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = undefined;
    }
  });

  it("enforces loopback Origin, proxy header rejection, and token auth on HTTP and WS", async () => {
    root = mkdtempSync(join(tmpdir(), "pots-web-unit-"));
    const botDir = join(root, "bots", "helper");
    const ownMem = join(botDir, "memory");
    const sharedMem = join(root, "memory");
    const secretsDir = join(root, "secrets");
    mkdirSync(ownMem, { recursive: true });
    mkdirSync(sharedMem, { recursive: true });
    mkdirSync(secretsDir, { recursive: true });
    writeFileSync(join(botDir, "bot.json"), JSON.stringify({ name: "Helper", channels: [{ id: "web", type: "web" }] }));

    // Seed bot.sqlite with gw_messages + FTS5 + bot_state
    const db = new DatabaseSync(join(botDir, "bot.sqlite"));
    db.exec(`
      CREATE TABLE bot_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE gw_places (address TEXT PRIMARY KEY, channel TEXT NOT NULL, name TEXT, kind TEXT NOT NULL, updated_at INTEGER NOT NULL, description TEXT);
      CREATE TABLE gw_people (address TEXT PRIMARY KEY, channel TEXT NOT NULL, name TEXT, real_name TEXT, updated_at INTEGER NOT NULL, bot INTEGER);
      CREATE TABLE gw_events (id INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT NOT NULL, inbox_event TEXT, kind TEXT NOT NULL, at INTEGER NOT NULL, place TEXT, thread TEXT, message TEXT, person TEXT, from_me INTEGER NOT NULL DEFAULT 0, mentions_me INTEGER NOT NULL DEFAULT 0, text TEXT, raw TEXT, wake TEXT);
      CREATE TABLE gw_messages (address TEXT PRIMARY KEY, channel TEXT NOT NULL, place TEXT, thread TEXT, person TEXT, from_me INTEGER NOT NULL DEFAULT 0, mentions_me INTEGER NOT NULL DEFAULT 0, text TEXT NOT NULL DEFAULT '', mentions TEXT, files TEXT, at INTEGER NOT NULL, edited_at INTEGER, deleted_at INTEGER, send_id TEXT, raw TEXT, reply_to TEXT, also_in_place INTEGER NOT NULL DEFAULT 0);
    `);
    const sqlAdapter = {
      exec: async (s: string) => void db.exec(s),
      run: async (s: string, ...p: unknown[]) => void db.prepare(s).run(...(p as never[])),
      get: async <T extends object>(s: string, ...p: unknown[]) => db.prepare(s).get(...(p as never[])) as T | undefined,
      all: async <T extends object>(s: string, ...p: unknown[]) => db.prepare(s).all(...(p as never[])) as unknown as T[],
      transaction: async <T>(cb: (tx: never) => Promise<T>) => cb(sqlAdapter as never),
    };
    const cold = new SqliteFtsColdStore(sqlAdapter);
    await cold.init();
    db.prepare("INSERT INTO gw_places VALUES (?, ?, ?, ?, ?, NULL)").run("web:#dm-owner", "web", "Web Chat", "dm", 1000);
    db.prepare("INSERT INTO gw_people VALUES (?, ?, ?, NULL, ?, 0)").run("web:@owner", "web", "Owner", 1000);
    db.prepare("INSERT INTO gw_messages (address, channel, place, person, from_me, text, at) VALUES (?, ?, ?, ?, 0, ?, ?)").run(
      "web:#dm-owner/m-seed-1",
      "web",
      "web:#dm-owner",
      "web:@owner",
      "Remember to review NixOS deployment checklist",
      1_700_000_000_000,
    );
    db.prepare("INSERT INTO bot_state VALUES ('memory_distill_at', ?)").run(String(1_700_000_050_000));
    db.prepare("INSERT INTO bot_state VALUES ('memory_distill_cursor', '0')").run();
    db.close();

    writeFileSync(profilePath(sharedMem), "# Profile\n- Prefers concise answers\n");
    writeFileSync(rollingPath(ownMem), "## 2026-12-07\n- Reviewed NixOS checklist\n");
    writeFileSync(join(ownMem, "MEMORY.md"), "- [Checklist](checklist.md) — NixOS checklist\n");
    writeFileSync(join(ownMem, "checklist.md"), "---\nname: checklist\ndescription: NixOS checklist\n---\n\nChecklist details.\n");

    const settingsFile = join(root, "settings.json");
    writeFileSync(settingsFile, JSON.stringify({ publicUrl: "https://public.example.test/" }));

    host = new PageHost({
      home: root,
      settingsFile,
      binDir: join(root, "bin"),
      print: () => {},
    });
    await host.start();
    const port = host.port!;

    const received: { eventId: string; raw: unknown }[] = [];
    const sink: ChannelSink = {
      receive: async (eventId, raw) => {
        received.push({ eventId, raw });
      },
      newestMessage: async () => undefined,
      logged: async () => [],
      threads: async () => [],
      places: async () => [],
      lastAlive: () => undefined,
      form: async () => undefined,
      formOpened: async () => {},
      formOpening: async () => undefined,
      sending: async () => {},
      log: () => {},
    };

    let distillCalled = 0;
    adapter = await loadChannel(
      {
        id: "web",
        type: "web",
        onDistill: async () => {
          distillCalled++;
          return { ran: true, processed: 1, cursor: 1, written: [rollingPath(ownMem)] };
        },
      },
      {
        botDir,
        botName: "Helper",
        http: host.channelHttp("helper", "web"),
        log: () => {},
      },
    );
    await adapter.start(sink);

    const token = ensureWebToken(webSecretFile(botDir, "web"));
    const origin = `http://127.0.0.1:${port}`;

    // 1. Missing/invalid token rejected with 401
    expect((await httpCall(port, "GET", "/chat/api/session")).status).toBe(401);
    expect((await httpCall(port, "GET", "/chat/api/memory", { headers: { authorization: "Bearer wrong-token" } })).status).toBe(401);
    expect((await httpCall(port, "POST", "/chat/api/auth", { headers: { "content-type": "application/json", origin }, body: JSON.stringify({ token: "nope" }) })).status).toBe(401);

    // 2. Proxy / Quick Tunnel headers rejected with 403 even with valid token
    const validHeaders = { authorization: `Bearer ${token}`, origin };
    expect((await httpCall(port, "GET", "/chat/api/session", { headers: { ...validHeaders, "cf-ray": "abc123" } })).status).toBe(403);
    expect((await httpCall(port, "GET", "/chat/api/session", { headers: { ...validHeaders, "x-forwarded-for": "1.2.3.4" } })).status).toBe(403);
    expect((await httpCall(port, "GET", "/chat/", { headers: { host: "evil.trycloudflare.com" } })).status).toBe(403);

    // 3. Cross-origin requests rejected with 403
    expect((await httpCall(port, "GET", "/chat/api/session", { headers: { authorization: `Bearer ${token}`, origin: "https://evil.example" } })).status).toBe(403);
    expect((await httpCall(port, "GET", "/chat/api/session", { headers: { authorization: `Bearer ${token}`, origin: "http://127.0.0.1:9999" } })).status).toBe(403);
    expect((await httpCall(port, "GET", "/chat/api/session", { headers: { authorization: `Bearer ${token}`, "sec-fetch-site": "cross-site" } })).status).toBe(403);

    // 4. WebSocket upgrade security: missing Origin, wrong Origin, proxy header, wrong token, missing token
    expect(await expectWsRejected(`ws://127.0.0.1:${port}/chat/ws?token=${token}`)).toBe(403);
    expect(await expectWsRejected(`ws://127.0.0.1:${port}/chat/ws?token=${token}`, { Origin: "https://evil.trycloudflare.com" })).toBe(403);
    expect(await expectWsRejected(`ws://127.0.0.1:${port}/chat/ws?token=${token}`, { Origin: origin, "cf-ray": "tunnel" })).toBe(403);
    expect(await expectWsRejected(`ws://127.0.0.1:${port}/chat/ws`, { Origin: origin })).toBe(401);
    expect(await expectWsRejected(`ws://127.0.0.1:${port}/chat/ws?token=wrong`, { Origin: origin })).toBe(401);

    // 5. Token query login sets HttpOnly SameSite=Strict cookie & strips query
    const loginRes = await httpCall(port, "GET", `/chat/?token=${encodeURIComponent(token)}`);
    expect(loginRes.status).toBe(302);
    expect(loginRes.headers.location).toBe("./");
    const setCookie = String(loginRes.headers["set-cookie"] ?? "");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    const cookiePair = setCookie.split(";")[0]!;

    // 6. HTML entry serves strict CSP & security headers
    const htmlRes = await httpCall(port, "GET", "/chat/", { headers: { cookie: cookiePair } });
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(htmlRes.headers["referrer-policy"]).toBe("no-referrer");
    expect(htmlRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(htmlRes.body).toContain("memory-drawer");

    // 7. Read-only History, Memory Drawer, Cold Search & Manual Distill endpoints
    const histRes = await httpCall(port, "GET", "/chat/api/history", { headers: { cookie: cookiePair, origin } });
    expect(histRes.status).toBe(200);
    const hist = JSON.parse(histRes.body) as { messages: { text: string }[] };
    expect(hist.messages.map((m) => m.text)).toEqual(["Remember to review NixOS deployment checklist"]);

    const memRes = await httpCall(port, "GET", "/chat/api/memory", { headers: { cookie: cookiePair, origin } });
    expect(memRes.status).toBe(200);
    const memJson = JSON.parse(memRes.body) as {
      memory: {
        profile: { text: string };
        rolling: { sections: { date: string; items: string[] }[] };
        indexes: { own: { status: string } };
        distill: { distilledAt: number | null };
      };
    };
    expect(memJson.memory.profile.text).toContain("Prefers concise answers");
    expect(memJson.memory.rolling.sections[0]).toEqual({ date: "2026-12-07", items: ["- Reviewed NixOS checklist"] });
    expect(memJson.memory.indexes.own.status).toContain("MEMORY.md: 1/200 lines");
    expect(memJson.memory.distill.distilledAt).toBe(1_700_000_050_000);

    const coldRes = await httpCall(port, "GET", "/chat/api/memory/cold?q=NixOS", { headers: { cookie: cookiePair, origin } });
    expect(coldRes.status).toBe(200);
    const coldJson = JSON.parse(coldRes.body) as { hits: { text: string }[] };
    expect(coldJson.hits).toHaveLength(1);
    expect(coldJson.hits[0]!.text).toContain("NixOS deployment checklist");

    // 8. Upload attachment + fetchFile + Multi-tab WebSocket broadcast + WorkingSign
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const uploadRes = await httpCall(port, "POST", "/chat/api/upload", {
      headers: { cookie: cookiePair, origin, "content-type": "image/png", "x-file-name": "shot.png" },
      body: pngBytes,
    });
    expect(uploadRes.status).toBe(200);
    const uploaded = JSON.parse(uploadRes.body) as { file: { url: string; previewUrl: string; name: string; type: string; size: number } };
    expect(uploaded.file.url).toMatch(/^web-file:/);
    const fetchedBytes = await adapter.fetchFile!({ url: uploaded.file.url }, new AbortController().signal);
    expect(Buffer.from(fetchedBytes as Uint8Array)).toEqual(pngBytes);

    const { ws: tabA, messages: msgsA } = await connectWs(`ws://127.0.0.1:${port}/chat/ws`, { Origin: origin, Cookie: cookiePair });
    const { ws: tabB, messages: msgsB } = await connectWs(`ws://127.0.0.1:${port}/chat/ws`, { Origin: origin, Authorization: `Bearer ${token}` });

    await waitFor(() => msgsA.some((m) => m.type === "hello") && msgsB.some((m) => m.type === "hello"), { what: "WS hello" });

    // Tab A sends message with attachment -> Tab B receives broadcast and sink receives event
    tabA.send(JSON.stringify({ type: "message", clientMsgId: "cm-1", text: "Check screenshot", files: [uploaded.file] }));
    await waitFor(
      () =>
        msgsA.some((m) => m.type === "ack" && m.clientMsgId === "cm-1") &&
        msgsB.some((m) => m.type === "message" && (m.message as { text: string }).text === "Check screenshot"),
      { what: "multi-tab message broadcast" },
    );
    expect(received.some((r) => (r.raw as { text?: string }).text === "Check screenshot")).toBe(true);

    // WorkingSign show/stop pushes to both tabs
    await adapter.working!.show("web:#dm-owner");
    await waitFor(() => msgsA.some((m) => m.type === "working" && m.active === true) && msgsB.some((m) => m.type === "working" && m.active === true), {
      what: "working show broadcast",
    });
    await adapter.working!.stop!("web:#dm-owner");
    await waitFor(() => msgsA.some((m) => m.type === "working" && m.active === false) && msgsB.some((m) => m.type === "working" && m.active === false), {
      what: "working stop broadcast",
    });

    // Distill API triggers distill and broadcasts memory_updated
    const distillRes = await httpCall(port, "POST", "/chat/api/memory/distill", {
      headers: { cookie: cookiePair, origin, "content-type": "application/json" },
      body: "{}",
    });
    expect(distillRes.status).toBe(200);
    expect(distillCalled).toBe(1);
    await waitFor(() => msgsA.some((m) => m.type === "memory_updated"), { what: "memory_updated broadcast" });

    tabA.close();
    tabB.close();
  });
});

describe("web channel end-to-end with gateway", { timeout: 60_000 }, () => {
  let model: FakeModel;
  let gateway: TestGateway;
  const replyQueue: FakeReply[] = [];

  beforeAll(async () => {
    model = await startFakeModel(
      (req) => {
        if (replyQueue.length > 0) return replyQueue.shift()!;
        const last = req.messages.at(-1);
        if (last?.role === "tool") return { text: "Done." };
        return { text: "Ok." };
      },
      { delayMs: 120 },
    );
    gateway = new TestGateway({ model, settings: { debounceMs: 50, debounceMaxMs: 200 } });
    // Add web channel alongside existing test channel
    const defPath = join(gateway.botDir, "bot.json");
    const def = JSON.parse(readFileSync(defPath, "utf8")) as { channels: unknown[] };
    def.channels.push({ id: "web", type: "web" });
    writeFileSync(defPath, JSON.stringify(def, null, 2));
    await gateway.start();
  }, 40_000);

  afterAll(async () => {
    await gateway?.dispose();
    await model?.close();
  });

  it("shares bot.sqlite across channels, supports inline buttons, WorkingSign, history, cold search and pots web CLI", async () => {
    // 1. pots web prints valid tokenized local URL and pots status shows it
    const webUrlOut = (await gateway.command("web", "--bot", BOT)).trim();
    const parsedUrl = new URL(webUrlOut);
    expect(parsedUrl.hostname).toBe("127.0.0.1");
    expect(parsedUrl.pathname).toBe(`/chat/${BOT}/web/`);
    const token = parsedUrl.searchParams.get("token")!;
    expect(token.length).toBeGreaterThanOrEqual(16);
    const port = Number(parsedUrl.port);
    const origin = `http://127.0.0.1:${port}`;

    const statusOut = await gateway.command("status");
    expect(statusOut).toContain(`web (${BOT}/web): http://127.0.0.1:${port}/chat/${BOT}/web/`);

    // 2. Send a message on the test channel first -> verify shared SQLite history via scope=all
    replyQueue.push({ text: "Noted from test channel" });
    gateway.say("general", "alice", "Shared memory token alfa99");
    await waitFor(() => gateway.query("SELECT 1 FROM gw_messages WHERE text = 'Shared memory token alfa99'").length === 1, { what: "test channel logged" });

    // 3. Connect WebSocket tab and send a message -> model replies via send & call (with inline buttons)
    const { ws, messages: events } = await connectWs(`ws://127.0.0.1:${port}/chat/${BOT}/web/ws?token=${encodeURIComponent(token)}`, { Origin: origin });
    await waitFor(() => events.some((e) => e.type === "hello"), { what: "web ws hello" });

    replyQueue.push({
      calls: [
        { name: "send", arguments: { to: "web:#dm-owner", text: "Working on it, see `/p/abcdefghijklmnop/`." } },
        {
          name: "call",
          arguments: {
            channel: "web",
            method: "send",
            params: {
              text: "Choose next step:",
              buttons: [[{ id: "approve", text: "Approve", style: "primary" }, { id: "cancel", text: "Cancel" }]],
            },
          },
        },
      ],
    });
    replyQueue.push({ text: "Done." });

    ws.send(JSON.stringify({ type: "message", clientMsgId: "e2e-1", text: "Prepare deployment" }));

    await waitFor(
      () =>
        events.some((e) => e.type === "message" && (e.message as { text: string }).text.includes("Working on it")) &&
        events.some((e) => e.type === "message" && (e.message as { text: string }).text === "Choose next step:"),
      { what: "bot outbound messages over WS" },
    );

    // WorkingSign transitioned true -> false during the run
    expect(events.some((e) => e.type === "working" && e.active === true)).toBe(true);
    await waitFor(() => events.some((e) => e.type === "working" && e.active === false), { what: "working stopped" });

    const btnMsg = events.find((e) => e.type === "message" && (e.message as { text: string }).text === "Choose next step:")!.message as {
      address: string;
      buttons: { id: string; text: string }[][];
    };
    expect(btnMsg.buttons[0]![0]!.id).toBe("approve");

    // 4. Click inline button -> enters sink.receive() -> logged as interaction & wakes bot
    replyQueue.push({ call: { name: "send", arguments: { to: "web:#dm-owner", text: "Confirmed approval!" } } });
    replyQueue.push({ text: "All done." });
    ws.send(JSON.stringify({ type: "interaction", messageId: btnMsg.address, buttonId: "approve", label: "Approve", data: "approve" }));

    await waitFor(
      () => events.some((e) => e.type === "message" && (e.message as { text: string }).text === "Confirmed approval!"),
      { what: "bot reply after inline button click" },
    );

    // 5. History loads web conversation & scope=all includes test channel message
    const webHist = JSON.parse(
      (await httpCall(port, "GET", `/chat/${BOT}/web/api/history?scope=web`, { headers: { authorization: `Bearer ${token}`, origin } })).body,
    ) as { messages: { text: string; clickedButtons?: string[] }[] };
    expect(webHist.messages.some((m) => m.text === "Prepare deployment")).toBe(true);
    expect(webHist.messages.find((m) => m.text === "Choose next step:")?.clickedButtons).toEqual(["approve"]);
    expect(webHist.messages.some((m) => m.text === "Shared memory token alfa99")).toBe(false);

    const allHist = JSON.parse(
      (await httpCall(port, "GET", `/chat/${BOT}/web/api/history?scope=all`, { headers: { authorization: `Bearer ${token}`, origin } })).body,
    ) as { messages: { text: string; channel: string }[] };
    expect(allHist.messages.some((m) => m.channel === CHANNEL && m.text === "Shared memory token alfa99")).toBe(true);

    // 6. Cold FTS5 search finds messages across channels
    const coldRes = JSON.parse(
      (await httpCall(port, "GET", `/chat/${BOT}/web/api/memory/cold?q=alfa99`, { headers: { authorization: `Bearer ${token}`, origin } })).body,
    ) as { hits: { text: string }[] };
    expect(coldRes.hits).toHaveLength(1);
    expect(coldRes.hits[0]!.text).toBe("Shared memory token alfa99");

    // 7. Verify secret token is never leaked in bot's gw_messages or gw_events
    expect(existsSync(webSecretFile(gateway.botDir, "web"))).toBe(true);
    const leaked = gateway.query("SELECT 1 FROM gw_messages WHERE text LIKE ?", `%${token}%`);
    expect(leaked).toHaveLength(0);

    ws.close();
  });
});
