import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { userInfo } from "node:os";
import { fileURLToPath } from "node:url";
import type {
  Address,
  ChannelAdapter,
  ChannelConfig,
  ChannelEnv,
  ChannelRequest,
  ChannelResponse,
  ChannelSink,
  ChannelSocket,
  FileInfo,
  Happening,
  PersonInfo,
  PlaceInfo,
  SentMessage,
  WorkingSign,
} from "../../core/channel.ts";
import { contentType, openFile, pathSegments } from "../../pages/files.ts";
import { extractRequestToken, verifyToken, webCookieName, webSecretFile } from "./auth.ts";
import { ensureWebToken } from "./auth.ts";
import { loadWebHistory, normalizeButtons, type WebButton, type WebMessage } from "./history.ts";
import { callBotControl, readMemorySnapshot, searchColdMemory, triggerDistill } from "./memory.ts";
import { previewUrlForFile, WebUploads } from "./uploads.ts";

// Built-in local-only Web Chat channel:
// - Shares the bot's single conversation and bot.sqlite with all other channels.
// - Mounted on PageHost strictly on 127.0.0.1 (/chat/<bot>/<channel>/ and /chat/) with origin + token checks.
// - Never exposed via Cloudflare Quick Tunnel or publicUrl.

const UI_DIR = fileURLToPath(new URL("../../../kit/web/", import.meta.url));
const PLACE_ID = "dm-owner";
const MAX_TEXT_CHARS = 200_000;
const SENT_CACHE_LIMIT = 500;
const COOKIE_MAX_AGE_SECONDS = 365 * 86_400;

const WEB_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' blob: data:",
  "connect-src 'self' ws://127.0.0.1:* ws://localhost:* ws://[::1]:*",
  "manifest-src 'self'",
  "worker-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join("; ");

interface WebRawRecord {
  readonly type: "message" | "edit" | "delete" | "reaction_added" | "reaction_removed" | "interaction";
  readonly id: string;
  readonly at: number;
  readonly place: string;
  readonly person: string;
  readonly text?: string;
  readonly message?: string;
  readonly replyTo?: string;
  readonly send_id?: string;
  readonly files?: FileInfo[];
  readonly buttons?: WebButton[][];
  readonly emoji?: string;
  readonly buttonId?: string;
  readonly label?: string;
  readonly data?: string;
}

interface WorkingState {
  active: boolean;
  at?: Address;
  since?: number;
}

export function createChannel(config: ChannelConfig, env: ChannelEnv): ChannelAdapter {
  return new WebChannel(config, env);
}

class WebChannel implements ChannelAdapter {
  readonly id: string;
  readonly #env: ChannelEnv;
  readonly #config: ChannelConfig;
  readonly #uiDir: string;
  readonly #secretFile: string;
  readonly #ownerName: string;
  readonly #uploads: WebUploads;
  readonly #sockets = new Set<ChannelSocket>();
  readonly #sentBySendId = new Map<string, SentMessage>();
  #sink?: ChannelSink;
  #token = "";
  #mount?: {
    readonly path: string;
    readonly url: () => string | undefined;
    readonly publicHosts: () => string[];
    close(): void;
  };
  #working: WorkingState = { active: false };

  readonly working: WorkingSign = {
    every: 4_000,
    show: async (at) => {
      const changed = !this.#working.active || this.#working.at !== at;
      if (!this.#working.active) {
        this.#working = { active: true, at, since: Date.now() };
      } else {
        this.#working = { ...this.#working, at };
      }
      if (changed) {
        this.#broadcast({ type: "working", ...this.#working });
      }
    },
    stop: async (at) => {
      if (!this.#working.active) return;
      this.#working = { active: false };
      this.#broadcast({ type: "working", active: false, at });
    },
  };

  constructor(config: ChannelConfig, env: ChannelEnv) {
    this.id = config.id;
    this.#config = config;
    this.#env = env;
    this.#uiDir = typeof config.uiDir === "string" ? config.uiDir : UI_DIR;
    this.#secretFile = webSecretFile(env.botDir, config.id, config.secrets);
    this.#ownerName = typeof config.ownerName === "string" && config.ownerName.trim() ? config.ownerName.trim() : defaultOwnerName();
    this.#uploads = new WebUploads(env.botDir);
  }

  get me(): PersonInfo {
    return { address: `${this.id}:@bot`, name: this.#env.botName, bot: true };
  }

  get placeAddress(): Address {
    return `${this.id}:#${PLACE_ID}`;
  }

  get ownerAddress(): Address {
    return `${this.id}:@owner`;
  }

  #placeInfo(): PlaceInfo {
    return { address: this.placeAddress, name: "Web Chat", kind: "dm" };
  }

  #messageAddress(messageId: string): Address {
    return `${this.id}:#${PLACE_ID}/${messageId}`;
  }

  owns(address: Address): boolean {
    return address.startsWith(`${this.id}:`);
  }

  placeOf(address: Address): Address | undefined {
    const parsed = this.#parse(address);
    return "place" in parsed ? `${this.id}:#${parsed.place}` : undefined;
  }

  #parse(address: Address): { place: string; message?: string } | { person: string } {
    if (!this.owns(address)) throw new Error(`not a ${this.id} address: ${address}`);
    const rest = address.slice(this.id.length + 1);
    const place = /^#([\w-]+)(?:\/([\w-]+))?$/.exec(rest);
    if (place) return { place: place[1]!, ...(place[2] ? { message: place[2] } : {}) };
    const person = /^@([\w-]+)$/.exec(rest);
    if (person) return { person: person[1]! };
    throw new Error(`bad ${this.id} address: ${address}`);
  }

  async start(sink: ChannelSink): Promise<void> {
    this.#sink = sink;
    this.#token = ensureWebToken(this.#secretFile);
    this.#uploads.ensureDirSync();
    if (this.#env.http?.serveLocal) {
      this.#mount = this.#env.http.serveLocal({
        checkAuth: (req) => this.#isAuthorized(req),
        http: (req) => this.#handleHttp(req),
        ws: (socket) => this.#handleWs(socket),
      });
      const baseUrl = this.#mount.url();
      sink.log("web chat ready", { path: `${this.#mount.path}/`, ...(baseUrl ? { url: baseUrl } : {}) });
    }
  }

  async backfill(): Promise<void> {}

  async stop(): Promise<void> {
    this.#mount?.close();
    this.#mount = undefined;
    for (const socket of [...this.#sockets]) {
      try {
        socket.close(1001, "server stopping");
      } catch {
        // Ignore socket close error during shutdown.
      }
    }
    this.#sockets.clear();
  }

  async translate(raw: unknown): Promise<Happening[]> {
    const record = raw as WebRawRecord;
    const fromMe = record.person === "bot" || record.send_id !== undefined;
    const person: PersonInfo = fromMe ? this.me : { address: this.ownerAddress, name: this.#ownerName, bot: false };
    const common = {
      at: record.at,
      place: this.#placeInfo(),
      person,
      fromMe,
      raw: record,
    };

    switch (record.type) {
      case "message":
        return [
          {
            kind: "message",
            ...common,
            message: this.#messageAddress(record.id),
            ...(record.replyTo ? { replyTo: this.#messageAddress(record.replyTo) } : {}),
            ...(fromMe ? {} : { mentionsMe: true }),
            text: record.text ?? "",
            ...(record.files?.length ? { files: record.files } : {}),
            ...(record.send_id ? { sendId: record.send_id } : {}),
          },
        ];
      case "edit":
        return [
          {
            kind: "edit",
            ...common,
            message: this.#messageAddress(record.message ?? record.id),
            text: record.text ?? "",
          },
        ];
      case "delete":
        return [
          {
            kind: "delete",
            ...common,
            message: this.#messageAddress(record.message ?? record.id),
          },
        ];
      case "reaction_added":
      case "reaction_removed":
        return [
          {
            kind: record.type,
            ...common,
            message: this.#messageAddress(record.message ?? record.id),
            text: record.emoji ?? "",
          },
        ];
      case "interaction": {
        const label = record.label?.trim();
        const data = record.data ?? record.buttonId ?? "none";
        return [
          {
            kind: "interaction",
            ...common,
            ...(record.message ? { message: this.#messageAddress(record.message) } : {}),
            text: `clicked button${label ? ` "${label}"` : ""} (data ${data})`,
          },
        ];
      }
      default:
        return [];
    }
  }

  checkText(_to: Address, text: string): string | undefined {
    if (text.length > MAX_TEXT_CHARS) return `message is over ${MAX_TEXT_CHARS} characters`;
    return undefined;
  }

  async send(to: Address, text: string, sendId: string): Promise<SentMessage> {
    const parsed = this.#parse(to);
    const replyTo = "place" in parsed ? parsed.message : undefined;
    await this.#sink?.sending(this.placeAddress);
    const id = `m-${randomUUID()}`;
    const at = Date.now();
    const record: WebRawRecord = {
      type: "message",
      id,
      at,
      place: PLACE_ID,
      person: "bot",
      text,
      send_id: sendId,
      ...(replyTo ? { replyTo } : {}),
    };
    const msgAddress = this.#messageAddress(id);
    const sent: SentMessage = { message: msgAddress, place: this.placeAddress, raw: record };
    if (this.#sentBySendId.size >= SENT_CACHE_LIMIT) {
      const oldest = this.#sentBySendId.keys().next().value;
      if (oldest !== undefined) this.#sentBySendId.delete(oldest);
    }
    this.#sentBySendId.set(sendId, sent);
    this.#broadcast({ type: "message", message: this.#toView(record) });
    return sent;
  }

  async findSent(_to: Address, sendId: string): Promise<SentMessage | undefined> {
    return this.#sentBySendId.get(sendId);
  }

  async react(message: Address, emoji: string, remove: boolean): Promise<void> {
    const parsed = this.#parse(message);
    if (!("place" in parsed) || !parsed.message) throw new Error(`not a message address: ${message}`);
    const cleanEmoji = emoji.replace(/^:|:$/g, "");
    const record: WebRawRecord = {
      type: remove ? "reaction_removed" : "reaction_added",
      id: `r-${randomUUID()}`,
      at: Date.now(),
      place: parsed.place,
      person: "bot",
      message: parsed.message,
      emoji: cleanEmoji,
    };
    await this.#sink?.receive(`react:${record.id}`, record);
    this.#broadcast({ type: "reaction", address: message, emoji: cleanEmoji, remove, fromMe: true });
  }

  async call(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method === "send" || method === "post" || method === "sendMessage") {
      const text = typeof params.text === "string" ? params.text : "";
      const buttons = normalizeButtons(
        params.buttons ?? (params.reply_markup as { inline_keyboard?: unknown } | undefined)?.inline_keyboard,
      );
      const files = await this.#resolveOutboundFiles(params.files);
      if (!text.trim() && buttons.length === 0 && files.length === 0) {
        throw new Error(`${method}: at least one of "text", "buttons", or "files" is required`);
      }
      const replyTo = typeof params.replyTo === "string" && this.owns(params.replyTo) ? this.#extractMessageId(params.replyTo) : undefined;
      await this.#sink?.sending(this.placeAddress);
      const id = `m-${randomUUID()}`;
      const at = Date.now();
      const record: WebRawRecord = {
        type: "message",
        id,
        at,
        place: PLACE_ID,
        person: "bot",
        text,
        ...(replyTo ? { replyTo } : {}),
        ...(files.length > 0 ? { files } : {}),
        ...(buttons.length > 0 ? { buttons } : {}),
      };
      await this.#sink?.receive(`call:${id}`, record);
      this.#broadcast({ type: "message", message: this.#toView(record) });
      return { message: this.#messageAddress(id), place: this.placeAddress };
    }

    if (method === "edit" || method === "editMessageText") {
      const address = typeof params.message === "string" ? params.message : "";
      const messageId = this.#extractMessageId(address);
      const text = typeof params.text === "string" ? params.text : "";
      const buttons = normalizeButtons(
        params.buttons ?? (params.reply_markup as { inline_keyboard?: unknown } | undefined)?.inline_keyboard,
      );
      const at = Date.now();
      const record: WebRawRecord = {
        type: "edit",
        id: `e-${randomUUID()}`,
        at,
        place: PLACE_ID,
        person: "bot",
        message: messageId,
        text,
        ...(buttons.length > 0 ? { buttons } : {}),
      };
      await this.#sink?.receive(`call:${record.id}`, record);
      this.#broadcast({ type: "edit", address: this.#messageAddress(messageId), text, editedAt: at, ...(buttons.length > 0 ? { buttons } : {}) });
      return { message: this.#messageAddress(messageId) };
    }

    if (method === "delete") {
      const address = typeof params.message === "string" ? params.message : "";
      const messageId = this.#extractMessageId(address);
      const record: WebRawRecord = {
        type: "delete",
        id: `d-${randomUUID()}`,
        at: Date.now(),
        place: PLACE_ID,
        person: "bot",
        message: messageId,
      };
      await this.#sink?.receive(`call:${record.id}`, record);
      this.#broadcast({ type: "delete", address: this.#messageAddress(messageId) });
      return { deleted: this.#messageAddress(messageId) };
    }

    throw new Error(`unknown method ${method}; methods: send, post, sendMessage, edit, editMessageText, delete`);
  }

  async fetchFile(file: FileInfo): Promise<Uint8Array> {
    return this.#uploads.fetchFile(file);
  }

  // ---- Auth & HTTP/WS ----

  #isAuthorized(request: ChannelRequest): boolean {
    const candidate = extractRequestToken(request, this.id);
    return verifyToken(candidate, this.#token);
  }

  #cookieHeader(): string {
    return `${webCookieName(this.id)}=${this.#token}; Max-Age=${COOKIE_MAX_AGE_SECONDS}; Path=/chat; HttpOnly; SameSite=Strict`;
  }

  async #handleHttp(request: ChannelRequest): Promise<ChannelResponse> {
    const queryAt = request.url.indexOf("?");
    const path = queryAt >= 0 ? request.url.slice(0, queryAt) : request.url;
    const query = queryAt >= 0 ? request.url.slice(queryAt + 1) : "";
    const method = request.method.toUpperCase();

    if (path === "/" && (method === "GET" || method === "HEAD")) {
      const params = new URLSearchParams(query);
      const qToken = params.get("token")?.trim();
      if (qToken && verifyToken(qToken, this.#token)) {
        return {
          status: 302,
          headers: {
            location: "./",
            "set-cookie": this.#cookieHeader(),
            "cache-control": "no-store",
          },
        };
      }
      return this.#serveUiFile("index.html", true);
    }

    if (path === "/api/auth" && method === "POST") {
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(request.body.toString("utf8") || "{}") as Record<string, unknown>;
      } catch {
        return { status: 400, body: { ok: false, error: "Invalid JSON" } };
      }
      const candidate = typeof body.token === "string" ? body.token.trim() : undefined;
      if (!verifyToken(candidate, this.#token)) {
        return { status: 401, body: { ok: false, error: "Invalid access token" } };
      }
      return {
        status: 200,
        headers: { "set-cookie": this.#cookieHeader() },
        body: { ok: true },
      };
    }

    if (path.startsWith("/api/")) {
      if (!this.#isAuthorized(request)) {
        return { status: 401, body: { ok: false, error: "Unauthorized" } };
      }
      return this.#handleApi(method, path, query, request);
    }

    if (method !== "GET" && method !== "HEAD") {
      return { status: 405, text: "Method not allowed." };
    }
    return this.#serveUiFile(path.slice(1), false);
  }

  async #handleApi(method: string, path: string, query: string, request: ChannelRequest): Promise<ChannelResponse> {
    if (path === "/api/session" && method === "GET") {
      const status = await callBotControl(this.#env.botDir, "GET", "/status").catch(() => undefined);
      const context = await callBotControl(this.#env.botDir, "GET", "/context").catch(() => undefined);
      return {
        status: 200,
        body: {
          ok: true,
          botName: this.#env.botName,
          channelId: this.id,
          place: this.placeAddress,
          ownerName: this.#ownerName,
          working: this.#working,
          publicHosts: this.#mount?.publicHosts() ?? [],
          ...(status ? { status } : {}),
          ...(context ? { context } : {}),
        },
      };
    }

    if (path === "/api/history" && method === "GET") {
      const params = new URLSearchParams(query);
      const scope = params.get("scope") === "all" ? "all" : "web";
      const limit = Number(params.get("limit") ?? 80);
      const beforeAtRaw = params.get("beforeAt");
      const beforeSeqRaw = params.get("beforeSeq");
      const beforeAt = beforeAtRaw !== null && Number.isFinite(Number(beforeAtRaw)) ? Number(beforeAtRaw) : undefined;
      const beforeSeq = beforeSeqRaw !== null && Number.isFinite(Number(beforeSeqRaw)) ? Number(beforeSeqRaw) : undefined;
      const history = loadWebHistory(this.#env.botDir, {
        place: this.placeAddress,
        scope,
        limit,
        ...(beforeAt !== undefined ? { beforeAt } : {}),
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
      });
      return { status: 200, body: { ok: true, ...history } };
    }

    if (path === "/api/upload" && method === "POST") {
      try {
        const contentTypeHeader = headerValue(request.headers["content-type"]);
        let bytes: Buffer;
        let name: string | undefined;
        let type: string | undefined;
        if (contentTypeHeader?.includes("application/json")) {
          const parsed = JSON.parse(request.body.toString("utf8") || "{}") as { name?: unknown; type?: unknown; dataBase64?: unknown };
          if (typeof parsed.dataBase64 !== "string" || !parsed.dataBase64) {
            return { status: 400, body: { ok: false, error: '"dataBase64" is required' } };
          }
          bytes = Buffer.from(parsed.dataBase64, "base64");
          name = typeof parsed.name === "string" ? parsed.name : undefined;
          type = typeof parsed.type === "string" ? parsed.type : undefined;
        } else {
          bytes = request.body;
          const rawHeaderName = headerValue(request.headers["x-file-name"]);
          name = rawHeaderName ? decodeURIComponentSafe(rawHeaderName) : undefined;
          type = contentTypeHeader;
        }
        const saved = await this.#uploads.saveBytes(bytes, name, type);
        return { status: 200, body: { ok: true, file: saved } };
      } catch (error) {
        return { status: 400, body: { ok: false, error: error instanceof Error ? error.message : String(error) } };
      }
    }

    if (path.startsWith("/api/file/") && (method === "GET" || method === "HEAD")) {
      const id = path.slice("/api/file/".length);
      const found = await this.#uploads.readById(id);
      if (!found) return { status: 404, text: "Not found." };
      return {
        status: 200,
        headers: {
          "content-type": found.type,
          "content-disposition": `inline; filename="${found.name.replace(/"/g, "_")}"`,
          "cache-control": "private, max-age=3600",
        },
        raw: found.data,
      };
    }

    if (path === "/api/memory" && method === "GET") {
      const snapshot = await readMemorySnapshot(this.#env.botDir);
      return { status: 200, body: { ok: true, memory: snapshot } };
    }

    if (path === "/api/memory/distill" && method === "POST") {
      try {
        const result = typeof this.#config.onDistill === "function"
          ? await (this.#config.onDistill as () => Promise<unknown>)()
          : await triggerDistill(this.#env.botDir);
        const memory = await readMemorySnapshot(this.#env.botDir);
        this.#broadcast({ type: "memory_updated", memory });
        return { status: 200, body: { ok: true, result, memory } };
      } catch (error) {
        return { status: 500, body: { ok: false, error: error instanceof Error ? error.message : String(error) } };
      }
    }

    if (path === "/api/memory/cold" && method === "GET") {
      const params = new URLSearchParams(query);
      try {
        const q = params.get("q") ?? params.get("query") ?? "";
        const since = params.get("since") ?? undefined;
        const until = params.get("until") ?? undefined;
        const place = params.get("place") ?? undefined;
        const person = params.get("person") ?? undefined;
        const limitRaw = params.get("limit");
        const limit = limitRaw !== null && Number.isFinite(Number(limitRaw)) ? Number(limitRaw) : undefined;
        const result = await searchColdMemory(this.#env.botDir, {
          query: q,
          ...(since ? { since } : {}),
          ...(until ? { until } : {}),
          ...(place ? { place } : {}),
          ...(person ? { person } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        return { status: 200, body: { ok: true, ...result } };
      } catch (error) {
        return { status: 400, body: { ok: false, error: error instanceof Error ? error.message : String(error) } };
      }
    }

    return { status: 404, body: { ok: false, error: "Not found" } };
  }

  async #serveUiFile(relPath: string, isHtmlEntry: boolean): Promise<ChannelResponse> {
    const root = await realpath(this.#uiDir).catch(() => undefined);
    const segments = pathSegments(relPath);
    if (!root || !segments || segments.length === 0) return { status: 404, text: "Not found." };
    const resolved = await openFile(root, segments, false, false);
    if (!resolved || resolved.kind !== "file") return { status: 404, text: "Not found." };
    try {
      const data = await resolved.handle.readFile();
      return {
        status: 200,
        headers: {
          "content-type": contentType(resolved.path),
          "cache-control": isHtmlEntry ? "no-store" : "private, no-cache",
          ...(isHtmlEntry ? { "content-security-policy": WEB_CSP, "x-frame-options": "DENY" } : {}),
        },
        raw: data,
      };
    } finally {
      await resolved.handle.close().catch(() => {});
    }
  }

  #handleWs(socket: ChannelSocket): void {
    this.#sockets.add(socket);
    this.#sendToSocket(socket, {
      type: "hello",
      botName: this.#env.botName,
      channelId: this.id,
      place: this.placeAddress,
      working: this.#working,
      publicHosts: this.#mount?.publicHosts() ?? [],
    });

    socket.onMessage((data) => {
      void this.#onSocketMessage(socket, data).catch((error) => {
        this.#sendToSocket(socket, { type: "error", error: error instanceof Error ? error.message : String(error) });
      });
    });

    socket.onClose(() => {
      this.#sockets.delete(socket);
    });
  }

  async #onSocketMessage(socket: ChannelSocket, rawBytes: Buffer): Promise<void> {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawBytes.toString("utf8")) as Record<string, unknown>;
    } catch {
      this.#sendToSocket(socket, { type: "error", error: "Invalid JSON message" });
      return;
    }

    if (payload.type === "ping") {
      this.#sendToSocket(socket, { type: "pong" });
      return;
    }

    if (payload.type === "message") {
      const clientMsgId = typeof payload.clientMsgId === "string" ? payload.clientMsgId : undefined;
      const text = typeof payload.text === "string" ? payload.text : "";
      const replyTo = typeof payload.replyTo === "string" && this.owns(payload.replyTo) ? this.#extractMessageId(payload.replyTo) : undefined;
      const files = sanitizeInboundFiles(payload.files);
      if (!text.trim() && files.length === 0) {
        this.#sendToSocket(socket, { type: "error", ...(clientMsgId ? { clientMsgId } : {}), error: "Message cannot be empty" });
        return;
      }
      const id = `m-${randomUUID()}`;
      const at = Date.now();
      const record: WebRawRecord = {
        type: "message",
        id,
        at,
        place: PLACE_ID,
        person: "owner",
        text,
        ...(replyTo ? { replyTo } : {}),
        ...(files.length > 0 ? { files } : {}),
      };
      if (!this.#sink) throw new Error("channel not started");
      await this.#sink.receive(`web:${id}`, record);
      const view = this.#toView(record);
      this.#sendToSocket(socket, { type: "ack", ...(clientMsgId ? { clientMsgId } : {}), message: view });
      this.#broadcast({ type: "message", message: view });
      return;
    }

    if (payload.type === "interaction") {
      const buttonId = typeof payload.buttonId === "string" ? payload.buttonId : typeof payload.data === "string" ? payload.data : "";
      const label = typeof payload.label === "string" ? payload.label : undefined;
      const data = typeof payload.data === "string" ? payload.data : buttonId;
      const msgAddr = typeof payload.messageId === "string" ? payload.messageId : undefined;
      const messageId = msgAddr && this.owns(msgAddr) ? this.#extractMessageId(msgAddr) : undefined;
      if (!buttonId) {
        this.#sendToSocket(socket, { type: "error", error: "buttonId is required" });
        return;
      }
      const id = `i-${randomUUID()}`;
      const at = Date.now();
      const record: WebRawRecord = {
        type: "interaction",
        id,
        at,
        place: PLACE_ID,
        person: "owner",
        ...(messageId ? { message: messageId } : {}),
        buttonId,
        ...(label ? { label } : {}),
        data,
      };
      if (!this.#sink) throw new Error("channel not started");
      await this.#sink.receive(`web:${id}`, record);
      this.#broadcast({
        type: "interaction",
        ...(messageId ? { address: this.#messageAddress(messageId) } : {}),
        buttonId,
        at,
      });
    }
  }

  #sendToSocket(socket: ChannelSocket, payload: unknown): void {
    try {
      socket.send(JSON.stringify(payload));
    } catch {
      this.#sockets.delete(socket);
    }
  }

  #broadcast(payload: unknown): void {
    const encoded = JSON.stringify(payload);
    for (const socket of [...this.#sockets]) {
      try {
        socket.send(encoded);
      } catch {
        this.#sockets.delete(socket);
      }
    }
  }

  #toView(record: WebRawRecord): WebMessage {
    const fromMe = record.person === "bot" || record.send_id !== undefined;
    const files = record.files?.map((file) => {
      const previewUrl = previewUrlForFile(file);
      return {
        ...(file.name ? { name: file.name } : {}),
        ...(file.type ? { type: file.type } : {}),
        ...(file.size !== undefined ? { size: file.size } : {}),
        ...(file.url ? { url: file.url } : {}),
        ...(previewUrl ? { previewUrl } : {}),
      };
    });
    return {
      address: this.#messageAddress(record.id),
      channel: this.id,
      place: this.placeAddress,
      placeName: "Web Chat",
      fromMe,
      person: fromMe ? this.me.address : this.ownerAddress,
      personName: fromMe ? this.#env.botName : this.#ownerName,
      text: record.text ?? "",
      at: record.at,
      editedAt: null,
      replyTo: record.replyTo ? this.#messageAddress(record.replyTo) : null,
      seq: 0,
      ...(files && files.length > 0 ? { files } : {}),
      ...(record.buttons && record.buttons.length > 0 ? { buttons: record.buttons } : {}),
    };
  }

  #extractMessageId(address: Address): string {
    const parsed = this.#parse(address);
    if (!("place" in parsed) || !parsed.message) throw new Error(`not a message address: ${address}`);
    return parsed.message;
  }

  async #resolveOutboundFiles(input: unknown): Promise<FileInfo[]> {
    if (!Array.isArray(input)) return [];
    const out: FileInfo[] = [];
    for (const item of input) {
      if (typeof item === "string" && item.trim()) {
        const saved = await this.#uploads.registerLocalFile(item.trim());
        out.push({ name: saved.name, type: saved.type, size: saved.size, url: saved.url });
      } else if (typeof item === "object" && item !== null) {
        const obj = item as Record<string, unknown>;
        if (typeof obj.path === "string" && obj.path.trim()) {
          const saved = await this.#uploads.registerLocalFile(
            obj.path.trim(),
            typeof obj.name === "string" ? obj.name : undefined,
            typeof obj.type === "string" ? obj.type : undefined,
          );
          out.push({ name: saved.name, type: saved.type, size: saved.size, url: saved.url });
        } else if (typeof obj.url === "string" && obj.url.startsWith("web-file:")) {
          out.push({
            ...(typeof obj.name === "string" ? { name: obj.name } : {}),
            ...(typeof obj.type === "string" ? { type: obj.type } : {}),
            ...(typeof obj.size === "number" ? { size: obj.size } : {}),
            url: obj.url,
          });
        }
      }
    }
    return out;
  }
}

function sanitizeInboundFiles(input: unknown): FileInfo[] {
  if (!Array.isArray(input)) return [];
  const out: FileInfo[] = [];
  for (const item of input) {
    if (typeof item !== "object" || item === null) continue;
    const f = item as Record<string, unknown>;
    if (typeof f.url !== "string" || !/^web-file:[A-Za-z0-9_-]{8,64}$/.test(f.url)) continue;
    out.push({
      ...(typeof f.name === "string" ? { name: f.name } : {}),
      ...(typeof f.type === "string" ? { type: f.type } : {}),
      ...(typeof f.size === "number" && Number.isFinite(f.size) ? { size: f.size } : {}),
      url: f.url,
    });
  }
  return out;
}

function headerValue(raw: string | string[] | undefined): string | undefined {
  if (Array.isArray(raw)) return raw[0]?.trim() || undefined;
  return typeof raw === "string" ? raw.trim() || undefined : undefined;
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function defaultOwnerName(): string {
  try {
    return userInfo().username || "You";
  } catch {
    return "You";
  }
}
