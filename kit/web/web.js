/* Pots Local Web Chat UI: pure ES6, zero external runtime dependencies, strict CSP safe. */
(function () {
  "use strict";

  const THEME_KEY = "pots-theme";
  const NOTIFY_KEY = "pots-web-notify";
  const DRAWER_KEY = "pots-web-drawer";

  const state = {
    botName: "Pots",
    place: "",
    scope: "web",
    publicHosts: [],
    messages: [],
    seenAddresses: new Set(),
    hasMore: false,
    nextBefore: null,
    working: { active: false },
    pendingFiles: [],
    uploading: false,
    ws: null,
    wsState: "connecting",
    reconnectAttempt: 0,
    reconnectTimer: null,
    pingTimer: null,
    memoryLoaded: false,
    theme: loadTheme(),
    notifyEnabled: localStorage.getItem(NOTIFY_KEY) === "1",
  };

  const el = {
    authGate: document.getElementById("auth-gate"),
    authForm: document.getElementById("auth-form"),
    authToken: document.getElementById("auth-token"),
    authError: document.getElementById("auth-error"),
    app: document.getElementById("app"),
    connDot: document.getElementById("conn-dot"),
    botName: document.getElementById("bot-name"),
    botSub: document.getElementById("bot-sub"),
    scopeWeb: document.getElementById("scope-web"),
    scopeAll: document.getElementById("scope-all"),
    notifyBtn: document.getElementById("notify-btn"),
    notifyLabel: document.getElementById("notify-label"),
    themeBtn: document.getElementById("theme-btn"),
    themeLabel: document.getElementById("theme-label"),
    drawerToggle: document.getElementById("drawer-toggle"),
    pendingBadge: document.getElementById("pending-badge"),
    chatPane: document.getElementById("chat-pane"),
    timelineScroll: document.getElementById("timeline-scroll"),
    loadOlderWrap: document.getElementById("load-older-wrap"),
    loadOlderBtn: document.getElementById("load-older-btn"),
    emptyState: document.getElementById("empty-state"),
    emptyTitle: document.getElementById("empty-title"),
    messages: document.getElementById("messages"),
    workingIndicator: document.getElementById("working-indicator"),
    workingText: document.getElementById("working-text"),
    jumpLatest: document.getElementById("jump-latest"),
    composerBox: document.getElementById("composer-box"),
    pendingFiles: document.getElementById("pending-files"),
    fileInput: document.getElementById("file-input"),
    attachBtn: document.getElementById("attach-btn"),
    composerInput: document.getElementById("composer-input"),
    sendBtn: document.getElementById("send-btn"),
    drawer: document.getElementById("memory-drawer"),
    drawerModelLine: document.getElementById("drawer-model-line"),
    memoryRefreshBtn: document.getElementById("memory-refresh-btn"),
    drawerCloseBtn: document.getElementById("drawer-close-btn"),
    distillBtn: document.getElementById("distill-btn"),
    distillLast: document.getElementById("distill-last"),
    distillPending: document.getElementById("distill-pending"),
    tidyLast: document.getElementById("tidy-last"),
    ctxUsage: document.getElementById("ctx-usage"),
    distillFeedback: document.getElementById("distill-feedback"),
    profileBudget: document.getElementById("profile-budget"),
    profileBar: document.getElementById("profile-bar"),
    profileContent: document.getElementById("profile-content"),
    rollingBudget: document.getElementById("rolling-budget"),
    rollingBar: document.getElementById("rolling-bar"),
    rollingContent: document.getElementById("rolling-content"),
    indexSummary: document.getElementById("index-summary"),
    indexContent: document.getElementById("index-content"),
    coldForm: document.getElementById("cold-form"),
    coldQuery: document.getElementById("cold-query"),
    coldSince: document.getElementById("cold-since"),
    coldUntil: document.getElementById("cold-until"),
    coldResults: document.getElementById("cold-results"),
    lightbox: document.getElementById("lightbox"),
    lightboxImg: document.getElementById("lightbox-img"),
    lightboxClose: document.getElementById("lightbox-close"),
  };

  // ---- Theme ----
  function loadTheme() {
    const v = localStorage.getItem(THEME_KEY);
    return v === "light" || v === "dark" ? v : "system";
  }

  function applyTheme(mode) {
    state.theme = mode;
    if (mode === "light" || mode === "dark") {
      document.documentElement.setAttribute("data-pots-theme", mode);
      localStorage.setItem(THEME_KEY, mode);
    } else {
      document.documentElement.removeAttribute("data-pots-theme");
      localStorage.removeItem(THEME_KEY);
    }
    el.themeLabel.textContent = mode === "light" ? "浅色" : mode === "dark" ? "深色" : "系统";
  }

  function cycleTheme() {
    const next = state.theme === "system" ? "light" : state.theme === "light" ? "dark" : "system";
    applyTheme(next);
  }

  // ---- Notifications ----
  function syncNotifyUi() {
    const supported = typeof Notification !== "undefined";
    const granted = supported && Notification.permission === "granted";
    const active = supported && granted && state.notifyEnabled;
    el.notifyBtn.classList.toggle("is-on", active);
    el.notifyLabel.textContent = !supported ? "不支持" : active ? "通知开" : "通知";
  }

  async function toggleNotify() {
    if (typeof Notification === "undefined") return;
    if (state.notifyEnabled && Notification.permission === "granted") {
      state.notifyEnabled = false;
      localStorage.setItem(NOTIFY_KEY, "0");
      syncNotifyUi();
      return;
    }
    const perm = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
    if (perm === "granted") {
      state.notifyEnabled = true;
      localStorage.setItem(NOTIFY_KEY, "1");
    }
    syncNotifyUi();
  }

  function maybeNotify(msg) {
    if (!msg.fromMe || !state.notifyEnabled) return;
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    if (!document.hidden && document.hasFocus()) return;
    const preview = (msg.text || "").replace(/\s+/g, " ").trim().slice(0, 140) || "发来了一条新消息";
    const note = new Notification(state.botName, { body: preview, tag: msg.address });
    note.onclick = () => {
      window.focus();
      note.close();
    };
  }

  // ---- API & Auth ----
  async function apiJson(url, options) {
    const res = await fetch(url, { credentials: "same-origin", ...options });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      showAuthGate();
      throw new Error("Unauthorized");
    }
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || "Request failed (" + res.status + ")");
    }
    return data;
  }

  function showAuthGate() {
    el.app.hidden = true;
    el.authGate.hidden = false;
    el.authToken.focus();
  }

  function showApp() {
    el.authGate.hidden = true;
    el.app.hidden = false;
  }

  async function bootstrap() {
    applyTheme(state.theme);
    syncNotifyUi();
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    }
    try {
      const session = await apiJson("./api/session");
      applySession(session);
      showApp();
      await loadHistory(true);
      connectWs();
      if (localStorage.getItem(DRAWER_KEY) === "1") {
        setDrawerOpen(true);
      } else {
        loadMemory().catch(() => {});
      }
    } catch {
      showAuthGate();
    }
  }

  function applySession(session) {
    state.botName = session.botName || "Pots";
    state.place = session.place || "";
    state.publicHosts = Array.isArray(session.publicHosts) ? session.publicHosts : [];
    document.title = state.botName + " · Pots";
    el.botName.textContent = state.botName;
    el.emptyTitle.textContent = state.botName + " 已就绪";
    if (session.status) {
      const model = session.status.model || "";
      el.drawerModelLine.textContent = model ? model : "运行中";
      el.botSub.textContent = model ? model + " · 127.0.0.1" : "本地常驻 · 127.0.0.1";
    }
    if (session.context && typeof session.context.used === "number" && typeof session.context.window === "number") {
      el.ctxUsage.textContent = Math.round(session.context.used / 1000) + "k / " + Math.round(session.context.window / 1000) + "k";
    }
    setWorking(session.working || { active: false });
  }

  // ---- WebSocket ----
  function setConnState(s) {
    state.wsState = s;
    updateStatusDot();
  }

  function updateStatusDot() {
    if (state.working.active) {
      el.connDot.setAttribute("data-state", "working");
      el.connDot.title = state.botName + " 正在思考与处理…";
    } else if (state.wsState === "connected") {
      el.connDot.setAttribute("data-state", "connected");
      el.connDot.title = "已连接 (127.0.0.1)";
    } else {
      el.connDot.setAttribute("data-state", "disconnected");
      el.connDot.title = "重连中…";
    }
  }

  function connectWs() {
    clearTimeout(state.reconnectTimer);
    clearInterval(state.pingTimer);
    const wsUrl = new URL("./ws", window.location.href);
    wsUrl.protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    setConnState("connecting");
    const ws = new WebSocket(wsUrl.toString());
    state.ws = ws;

    ws.onopen = () => {
      state.reconnectAttempt = 0;
      setConnState("connected");
      state.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ping" }));
      }, 25000);
    };

    ws.onmessage = (event) => {
      let data;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      handleWsEvent(data);
    };

    ws.onclose = (ev) => {
      clearInterval(state.pingTimer);
      if (state.ws === ws) state.ws = null;
      if (ev.code === 1008 || ev.code === 4401) {
        showAuthGate();
        return;
      }
      setConnState("disconnected");
      const delay = Math.min(15000, 800 * Math.pow(1.6, state.reconnectAttempt++));
      state.reconnectTimer = setTimeout(connectWs, delay);
    };

    ws.onerror = () => {
      // onclose handles reconnect.
    };
  }

  function handleWsEvent(ev) {
    switch (ev.type) {
      case "hello":
        if (Array.isArray(ev.publicHosts)) state.publicHosts = ev.publicHosts;
        if (ev.working) setWorking(ev.working);
        break;
      case "working":
        setWorking({ active: Boolean(ev.active), at: ev.at, since: ev.since });
        break;
      case "message":
        if (ev.message) {
          const added = appendLiveMessage(ev.message);
          if (added) maybeNotify(ev.message);
        }
        break;
      case "edit":
        updateMessageText(ev.address, ev.text, ev.buttons, ev.editedAt);
        break;
      case "delete":
        removeMessage(ev.address);
        break;
      case "reaction":
        applyReaction(ev.address, ev.emoji, ev.remove, ev.fromMe);
        break;
      case "interaction":
        markButtonClicked(ev.address, ev.buttonId);
        break;
      case "memory_updated":
        if (ev.memory) renderMemory(ev.memory);
        else loadMemory().catch(() => {});
        break;
      default:
        break;
    }
  }

  function setWorking(w) {
    state.working = w && w.active ? w : { active: false };
    el.workingIndicator.hidden = !state.working.active;
    if (state.working.active) {
      el.workingText.textContent = state.botName + " 正在思考与处理…";
      if (isNearBottom()) scrollToBottom();
    }
    updateStatusDot();
  }

  // ---- History & Timeline ----
  async function loadHistory(initial) {
    const params = new URLSearchParams({ scope: state.scope, limit: "80" });
    if (!initial && state.nextBefore) {
      params.set("beforeAt", String(state.nextBefore.at));
      params.set("beforeSeq", String(state.nextBefore.seq));
    }
    const res = await apiJson("./api/history?" + params.toString());
    const incoming = Array.isArray(res.messages) ? res.messages : [];
    state.hasMore = Boolean(res.hasMore);
    state.nextBefore = res.nextBefore || null;
    el.loadOlderWrap.hidden = !state.hasMore;

    if (initial) {
      state.messages = [];
      state.seenAddresses.clear();
      for (const m of incoming) {
        state.messages.push(m);
        state.seenAddresses.add(m.address);
      }
      renderTimeline();
      scrollToBottom();
    } else {
      const prevHeight = el.timelineScroll.scrollHeight;
      const fresh = incoming.filter((m) => !state.seenAddresses.has(m.address));
      for (const m of fresh) state.seenAddresses.add(m.address);
      state.messages = fresh.concat(state.messages);
      renderTimeline();
      el.timelineScroll.scrollTop = el.timelineScroll.scrollHeight - prevHeight;
    }
  }

  function appendLiveMessage(msg) {
    if (!msg || !msg.address || state.seenAddresses.has(msg.address)) return false;
    if (state.scope === "web" && state.place && msg.place && msg.place !== state.place) return false;
    const stick = isNearBottom();
    state.seenAddresses.add(msg.address);
    state.messages.push(msg);
    renderTimeline();
    if (stick || !msg.fromMe) scrollToBottom();
    return true;
  }

  function updateMessageText(address, text, buttons, editedAt) {
    const msg = state.messages.find((m) => m.address === address);
    if (!msg) return;
    msg.text = text;
    if (buttons) msg.buttons = buttons;
    if (editedAt) msg.editedAt = editedAt;
    renderTimeline();
  }

  function removeMessage(address) {
    const idx = state.messages.findIndex((m) => m.address === address);
    if (idx < 0) return;
    state.messages.splice(idx, 1);
    state.seenAddresses.delete(address);
    renderTimeline();
  }

  function applyReaction(address, emoji, remove, fromMe) {
    const msg = state.messages.find((m) => m.address === address);
    if (!msg) return;
    const list = Array.isArray(msg.reactions) ? msg.reactions.slice() : [];
    const idx = list.findIndex((r) => r.emoji === emoji && Boolean(r.fromMe) === Boolean(fromMe));
    if (remove && idx >= 0) list.splice(idx, 1);
    if (!remove && idx < 0) list.push({ emoji, fromMe: Boolean(fromMe) });
    msg.reactions = list;
    renderTimeline();
  }

  function markButtonClicked(address, buttonId) {
    if (!address || !buttonId) return;
    const msg = state.messages.find((m) => m.address === address);
    if (!msg) return;
    const list = Array.isArray(msg.clickedButtons) ? msg.clickedButtons.slice() : [];
    if (!list.includes(buttonId)) list.push(buttonId);
    msg.clickedButtons = list;
    renderTimeline();
  }

  function renderTimeline() {
    el.messages.textContent = "";
    el.emptyState.hidden = state.messages.length > 0;
    let lastDay = "";
    for (let i = 0; i < state.messages.length; i++) {
      const msg = state.messages[i];
      const day = dayKey(msg.at);
      if (day !== lastDay) {
        lastDay = day;
        const div = document.createElement("div");
        div.className = "date-divider";
        div.textContent = formatDayLabel(day);
        el.messages.appendChild(div);
      }
      const prev = i > 0 ? state.messages[i - 1] : null;
      const sameAuthorGroup = prev && dayKey(prev.at) === day && prev.fromMe === msg.fromMe && prev.channel === msg.channel && msg.at - prev.at < 120000;
      el.messages.appendChild(renderMessageNode(msg, Boolean(sameAuthorGroup)));
    }
  }

  function renderMessageNode(msg, compact) {
    const wrap = document.createElement("article");
    wrap.className = "msg " + (msg.fromMe ? "msg-bot" : "msg-user");
    wrap.dataset.address = msg.address;

    if (!compact) {
      const meta = document.createElement("div");
      meta.className = "msg-meta";
      const author = document.createElement("span");
      author.className = "msg-author";
      author.textContent = msg.fromMe ? state.botName : (msg.personName || "我");
      meta.appendChild(author);
      if (state.scope === "all" && msg.channel) {
        const tag = document.createElement("span");
        tag.className = "msg-channel-tag";
        tag.textContent = msg.channel;
        meta.appendChild(tag);
      }
      const time = document.createElement("time");
      time.textContent = formatClock(msg.at);
      if (msg.editedAt) time.textContent += " · 已编辑";
      meta.appendChild(time);
      wrap.appendChild(meta);
    }

    if (msg.text) {
      if (msg.fromMe) {
        const prose = document.createElement("div");
        prose.className = "msg-prose";
        renderMarkdownInto(prose, msg.text);
        wrap.appendChild(prose);
      } else {
        const bubble = document.createElement("div");
        bubble.className = "msg-bubble-user msg-prose";
        renderMarkdownInto(bubble, msg.text);
        wrap.appendChild(bubble);
      }
    }

    if (Array.isArray(msg.files) && msg.files.length > 0) {
      const filesEl = document.createElement("div");
      filesEl.className = "msg-files";
      for (const f of msg.files) {
        const isImage = typeof f.type === "string" && f.type.startsWith("image/");
        const src = f.previewUrl || "";
        if (isImage && src) {
          const img = document.createElement("img");
          img.className = "msg-img";
          img.src = src;
          img.alt = f.name || "图片";
          img.loading = "lazy";
          img.onclick = () => openLightbox(src, f.name || "图片");
          filesEl.appendChild(img);
        } else {
          const chip = document.createElement("a");
          chip.className = "file-chip";
          chip.href = src || "#";
          if (src) {
            chip.target = "_blank";
            chip.rel = "noopener";
          }
          chip.textContent = (f.name || "附件") + (typeof f.size === "number" ? " (" + formatBytes(f.size) + ")" : "");
          filesEl.appendChild(chip);
        }
      }
      wrap.appendChild(filesEl);
    }

    if (Array.isArray(msg.buttons) && msg.buttons.length > 0) {
      const clickedSet = new Set(msg.clickedButtons || []);
      const btnsWrap = document.createElement("div");
      btnsWrap.className = "msg-buttons";
      for (const row of msg.buttons) {
        const rowEl = document.createElement("div");
        rowEl.className = "btn-row";
        for (const btn of row) {
          if (btn.url) {
            const link = document.createElement("a");
            const resolved = resolveSameOriginPageUrl(btn.url);
            link.className = "inline-btn" + (btn.style ? " style-" + btn.style : "");
            link.href = resolved.href;
            link.target = "_blank";
            link.rel = "noopener";
            link.textContent = btn.text + (resolved.isLocalPage ? " ↗" : "");
            rowEl.appendChild(link);
          } else {
            const button = document.createElement("button");
            button.type = "button";
            const wasClicked = clickedSet.has(btn.id) || (btn.data && clickedSet.has(btn.data));
            button.className = "inline-btn" + (btn.style ? " style-" + btn.style : "") + (wasClicked ? " is-clicked" : "");
            button.textContent = wasClicked ? btn.text + " ✓" : btn.text;
            button.onclick = () => sendInteraction(msg.address, btn);
            rowEl.appendChild(button);
          }
        }
        btnsWrap.appendChild(rowEl);
      }
      wrap.appendChild(btnsWrap);
    }

    if (Array.isArray(msg.reactions) && msg.reactions.length > 0) {
      const reactWrap = document.createElement("div");
      reactWrap.className = "msg-reactions";
      for (const r of msg.reactions) {
        const pill = document.createElement("span");
        pill.className = "reaction-pill";
        pill.textContent = r.emoji;
        reactWrap.appendChild(pill);
      }
      wrap.appendChild(reactWrap);
    }

    return wrap;
  }

  function sendInteraction(messageAddress, btn) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
    state.ws.send(
      JSON.stringify({
        type: "interaction",
        messageId: messageAddress,
        buttonId: btn.id,
        label: btn.text,
        data: btn.data !== undefined ? btn.data : btn.id,
      }),
    );
    markButtonClicked(messageAddress, btn.id);
  }

  // ---- Safe Markdown Renderer (GFM tables, code fences + copy, inline code, links, same-origin Pages) ----
  function renderMarkdownInto(container, markdown) {
    const lines = String(markdown || "").replace(/\r\n/g, "\n").split("\n");
    let i = 0;

    const isFence = (line) => /^```([^\s`]*)\s*$/.exec(line);
    const isHeading = (line) => /^(#{1,4})\s+(.+)$/.exec(line);
    const isHr = (line) => /^\s*(?:[-*_]\s*){3,}$/.test(line);
    const isBlockquote = (line) => /^>\s?(.*)$/.test(line);
    const isUl = (line) => /^[-*+]\s+(.+)$/.exec(line);
    const isOl = (line) => /^\d+\.\s+(.+)$/.exec(line);
    const isTableSep = (line) => /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line) || /^\s*\|\s*:?-{3,}:?\s*\|\s*$/.test(line);

    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) {
        i++;
        continue;
      }

      const fence = isFence(line);
      if (fence) {
        const lang = fence[1] || "";
        i++;
        const codeLines = [];
        while (i < lines.length && !/^```\s*$/.test(lines[i])) {
          codeLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++;
        container.appendChild(buildCodeBlock(lang, codeLines.join("\n")));
        continue;
      }

      const heading = isHeading(line);
      if (heading) {
        const h = document.createElement("h" + heading[1].length);
        appendInline(h, heading[2]);
        container.appendChild(h);
        i++;
        continue;
      }

      if (isHr(line)) {
        container.appendChild(document.createElement("hr"));
        i++;
        continue;
      }

      if (isBlockquote(line)) {
        const quoteLines = [];
        while (i < lines.length && isBlockquote(lines[i])) {
          quoteLines.push(lines[i].replace(/^>\s?/, ""));
          i++;
        }
        const bq = document.createElement("blockquote");
        renderMarkdownInto(bq, quoteLines.join("\n"));
        container.appendChild(bq);
        continue;
      }

      if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        const headers = splitTableRow(line);
        const aligns = parseTableAligns(lines[i + 1]);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
          rows.push(splitTableRow(lines[i]));
          i++;
        }
        container.appendChild(buildTable(headers, aligns, rows));
        continue;
      }

      if (isUl(line)) {
        const ul = document.createElement("ul");
        while (i < lines.length) {
          const item = isUl(lines[i]);
          if (!item) break;
          const li = document.createElement("li");
          const task = /^\[( |x|X)\]\s+(.*)$/.exec(item[1]);
          if (task) {
            const cb = document.createElement("input");
            cb.type = "checkbox";
            cb.disabled = true;
            cb.checked = task[1].toLowerCase() === "x";
            li.appendChild(cb);
            li.appendChild(document.createTextNode(" "));
            appendInline(li, task[2]);
          } else {
            appendInline(li, item[1]);
          }
          ul.appendChild(li);
          i++;
        }
        container.appendChild(ul);
        continue;
      }

      if (isOl(line)) {
        const ol = document.createElement("ol");
        while (i < lines.length) {
          const item = isOl(lines[i]);
          if (!item) break;
          const li = document.createElement("li");
          appendInline(li, item[1]);
          ol.appendChild(li);
          i++;
        }
        container.appendChild(ol);
        continue;
      }

      const paraLines = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !isFence(lines[i]) &&
        !isHeading(lines[i]) &&
        !isHr(lines[i]) &&
        !isBlockquote(lines[i]) &&
        !isUl(lines[i]) &&
        !isOl(lines[i]) &&
        !(lines[i].includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1]))
      ) {
        paraLines.push(lines[i]);
        i++;
      }
      const p = document.createElement("p");
      for (let j = 0; j < paraLines.length; j++) {
        if (j > 0) p.appendChild(document.createElement("br"));
        appendInline(p, paraLines[j]);
      }
      container.appendChild(p);
    }
  }

  function buildCodeBlock(lang, codeText) {
    const box = document.createElement("div");
    box.className = "code-block";
    const head = document.createElement("div");
    head.className = "code-head";
    const langEl = document.createElement("span");
    langEl.textContent = lang || "text";
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "code-copy";
    copyBtn.textContent = "复制";
    copyBtn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(codeText);
        copyBtn.textContent = "已复制 ✓";
        setTimeout(() => (copyBtn.textContent = "复制"), 1600);
      } catch {
        copyBtn.textContent = "复制失败";
      }
    };
    head.appendChild(langEl);
    head.appendChild(copyBtn);
    const pre = document.createElement("pre");
    const code = document.createElement("code");
    code.textContent = codeText;
    pre.appendChild(code);
    box.appendChild(head);
    box.appendChild(pre);
    return box;
  }

  function splitTableRow(line) {
    let s = line.trim();
    if (s.startsWith("|")) s = s.slice(1);
    if (s.endsWith("|")) s = s.slice(0, -1);
    return s.split("|").map((c) => c.trim());
  }

  function parseTableAligns(line) {
    return splitTableRow(line).map((cell) => {
      const left = cell.startsWith(":");
      const right = cell.endsWith(":");
      if (left && right) return "center";
      if (right) return "right";
      return "left";
    });
  }

  function buildTable(headers, aligns, rows) {
    const wrap = document.createElement("div");
    wrap.className = "md-table-wrap";
    const table = document.createElement("table");
    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");
    headers.forEach((cell, idx) => {
      const th = document.createElement("th");
      if (aligns[idx]) th.style.textAlign = aligns[idx];
      appendInline(th, cell);
      headRow.appendChild(th);
    });
    thead.appendChild(headRow);
    table.appendChild(thead);
    const tbody = document.createElement("tbody");
    for (const row of rows) {
      const tr = document.createElement("tr");
      headers.forEach((_, idx) => {
        const td = document.createElement("td");
        if (aligns[idx]) td.style.textAlign = aligns[idx];
        appendInline(td, row[idx] || "");
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    return wrap;
  }

  function appendInline(parent, text) {
    const tokenRe = /(`[^`]+`|\[[^\]]+\]\([^)\s]+\)|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*\n]+\*|https?:\/\/[^\s<>()]+)/g;
    let last = 0;
    let m;
    while ((m = tokenRe.exec(text)) !== null) {
      if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
      const tok = m[0];
      if (tok.startsWith("`")) {
        const code = document.createElement("code");
        code.textContent = tok.slice(1, -1);
        parent.appendChild(code);
      } else if (tok.startsWith("[")) {
        const linkMatch = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(tok);
        if (linkMatch) parent.appendChild(buildLink(linkMatch[1], linkMatch[2]));
        else parent.appendChild(document.createTextNode(tok));
      } else if (tok.startsWith("**")) {
        const b = document.createElement("strong");
        appendInline(b, tok.slice(2, -2));
        parent.appendChild(b);
      } else if (tok.startsWith("~~")) {
        const del = document.createElement("del");
        appendInline(del, tok.slice(2, -2));
        parent.appendChild(del);
      } else if (tok.startsWith("*")) {
        const em = document.createElement("em");
        appendInline(em, tok.slice(1, -1));
        parent.appendChild(em);
      } else if (/^https?:\/\//i.test(tok)) {
        const trimmed = tok.replace(/[.,;:!?。，；：！？、）\]]+$/, "");
        const trailing = tok.slice(trimmed.length);
        parent.appendChild(buildLink(trimmed, trimmed));
        if (trailing) parent.appendChild(document.createTextNode(trailing));
      }
      last = tokenRe.lastIndex;
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
  }

  function resolveSameOriginPageUrl(rawUrl) {
    try {
      const parsed = new URL(rawUrl, window.location.origin);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { href: "#", isLocalPage: false };
      const pagePath = /^\/(p|s|d|g)\/[A-Za-z0-9_-]{16,128}(\/.*)?$/.test(parsed.pathname);
      const sameLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
      const knownHost = state.publicHosts.some((h) => h.toLowerCase() === parsed.host.toLowerCase()) || parsed.hostname.endsWith(".trycloudflare.com");
      if (pagePath && (sameLoopback || knownHost)) {
        return {
          href: window.location.origin + parsed.pathname + parsed.search + parsed.hash,
          isLocalPage: true,
        };
      }
      return { href: parsed.href, isLocalPage: false };
    } catch {
      return { href: "#", isLocalPage: false };
    }
  }

  function buildLink(label, rawUrl) {
    const resolved = resolveSameOriginPageUrl(rawUrl);
    const a = document.createElement("a");
    a.href = resolved.href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    if (resolved.isLocalPage) {
      a.className = "pages-link";
      a.appendChild(document.createTextNode(label));
      const tag = document.createElement("span");
      tag.className = "pages-link-tag";
      tag.textContent = "本地直开";
      a.appendChild(tag);
    } else {
      a.textContent = label;
    }
    return a;
  }

  // ---- Composer & File Upload ----
  function syncComposer() {
    const hasContent = el.composerInput.value.trim().length > 0 || state.pendingFiles.length > 0;
    el.sendBtn.disabled = !hasContent || state.uploading;
    el.composerInput.style.height = "auto";
    el.composerInput.style.height = Math.min(180, el.composerInput.scrollHeight) + "px";
  }

  function renderPendingFiles() {
    el.pendingFiles.textContent = "";
    el.pendingFiles.hidden = state.pendingFiles.length === 0;
    state.pendingFiles.forEach((file, index) => {
      const chip = document.createElement("div");
      chip.className = "pending-item";
      if (file.type && file.type.startsWith("image/") && file.previewUrl) {
        const img = document.createElement("img");
        img.src = file.previewUrl;
        img.alt = file.name;
        chip.appendChild(img);
      }
      const name = document.createElement("span");
      name.className = "pending-name";
      name.textContent = file.name;
      chip.appendChild(name);
      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "pending-remove";
      rm.textContent = "×";
      rm.onclick = () => {
        state.pendingFiles.splice(index, 1);
        renderPendingFiles();
        syncComposer();
      };
      chip.appendChild(rm);
      el.pendingFiles.appendChild(chip);
    });
  }

  async function uploadFiles(fileList) {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;
    state.uploading = true;
    syncComposer();
    try {
      for (const file of files) {
        const buf = await file.arrayBuffer();
        const res = await fetch("./api/upload", {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "content-type": file.type || "application/octet-stream",
            "x-file-name": encodeURIComponent(file.name || "attachment"),
          },
          body: buf,
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || "Upload failed");
        state.pendingFiles.push(data.file);
      }
      renderPendingFiles();
    } catch (err) {
      alert("上传失败：" + (err && err.message ? err.message : String(err)));
    } finally {
      state.uploading = false;
      syncComposer();
    }
  }

  function sendCurrentMessage() {
    const text = el.composerInput.value;
    if (!text.trim() && state.pendingFiles.length === 0) return;
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      connectWs();
      return;
    }
    const payload = {
      type: "message",
      clientMsgId: "c-" + Date.now() + "-" + Math.random().toString(16).slice(2, 8),
      text,
      files: state.pendingFiles.map((f) => ({ name: f.name, type: f.type, size: f.size, url: f.url })),
    };
    state.ws.send(JSON.stringify(payload));
    el.composerInput.value = "";
    state.pendingFiles = [];
    renderPendingFiles();
    syncComposer();
    el.composerInput.focus();
  }

  // ---- Memory & Status Drawer ----
  function setDrawerOpen(open) {
    el.drawer.hidden = !open;
    el.drawerToggle.setAttribute("aria-expanded", open ? "true" : "false");
    localStorage.setItem(DRAWER_KEY, open ? "1" : "0");
    if (open) loadMemory().catch(() => {});
  }

  async function loadMemory() {
    const data = await apiJson("./api/memory");
    state.memoryLoaded = true;
    renderMemory(data.memory);
  }

  function renderMemory(mem) {
    if (!mem) return;
    const d = mem.distill || {};
    el.distillLast.textContent = d.distilledAt ? formatDateTime(d.distilledAt) : "从未提炼";
    el.distillPending.textContent = String(d.pendingMessages ?? 0) + " 条";
    el.tidyLast.textContent = d.tidiedAt ? formatDateTime(d.tidiedAt) : "—";

    const pending = d.pendingMessages ?? 0;
    el.pendingBadge.hidden = pending <= 0;
    el.pendingBadge.textContent = String(pending);

    // Profile
    const p = mem.profile;
    el.profileBudget.textContent = p.chars + " / " + p.maxChars + " chars · " + p.lines + "/" + p.maxLines + "L";
    el.profileBar.style.width = Math.min(100, Math.round((p.chars / Math.max(1, p.maxChars)) * 100)) + "%";
    el.profileContent.textContent = "";
    if (p.text) {
      const pre = document.createElement("pre");
      pre.className = "mem-pre";
      pre.textContent = p.text;
      el.profileContent.appendChild(pre);
    } else {
      const empty = document.createElement("p");
      empty.className = "muted small-note";
      empty.textContent = "尚无长期画像记录（profile.md 为空）。";
      el.profileContent.appendChild(empty);
    }

    // Rolling 7d
    const r = mem.rolling;
    el.rollingBudget.textContent = r.chars + " / " + r.maxChars + " chars · " + r.lines + "/" + r.maxLines + "L";
    el.rollingBar.style.width = Math.min(100, Math.round((r.chars / Math.max(1, r.maxChars)) * 100)) + "%";
    el.rollingContent.textContent = "";
    if (Array.isArray(r.sections) && r.sections.length > 0) {
      for (const sec of r.sections) {
        const dayEl = document.createElement("div");
        dayEl.className = "mem-day";
        const title = document.createElement("div");
        title.className = "mem-day-title";
        title.textContent = sec.date;
        dayEl.appendChild(title);
        const ul = document.createElement("ul");
        for (const item of sec.items) {
          const li = document.createElement("li");
          li.textContent = item.replace(/^- /, "");
          ul.appendChild(li);
        }
        dayEl.appendChild(ul);
        el.rollingContent.appendChild(dayEl);
      }
    } else if (r.text) {
      const pre = document.createElement("pre");
      pre.className = "mem-pre";
      pre.textContent = r.text;
      el.rollingContent.appendChild(pre);
    } else {
      const empty = document.createElement("p");
      empty.className = "muted small-note";
      empty.textContent = "近 7 天暂无提炼摘要（rolling-7d.md 为空）。";
      el.rollingContent.appendChild(empty);
    }

    // Indexes
    const own = mem.indexes.own;
    const shared = mem.indexes.shared;
    el.indexSummary.textContent = mem.autoMemory ? "已启用" : "已关闭";
    el.indexContent.textContent = "";
    renderIndexBlock(el.indexContent, "专属记忆索引 (bot/memory/MEMORY.md)", own);
    renderIndexBlock(el.indexContent, "共享记忆索引 (~/.pots/memory/MEMORY.md)", shared);
  }

  function renderIndexBlock(parent, title, idx) {
    const box = document.createElement("div");
    box.className = "mem-index-block";
    const head = document.createElement("strong");
    head.style.fontSize = "12px";
    head.textContent = title;
    box.appendChild(head);
    const stat = document.createElement("div");
    stat.className = "muted";
    stat.style.fontSize = "12px";
    stat.textContent = idx.status || "MEMORY.md 为空";
    box.appendChild(stat);
    if (idx.missing.length > 0) {
      const w = document.createElement("div");
      w.className = "mem-warn";
      w.textContent = "失效链接: " + idx.missing.join(", ");
      box.appendChild(w);
    }
    if (idx.unlisted.length > 0) {
      const w = document.createElement("div");
      w.className = "mem-warn";
      w.textContent = "未索引文件: " + idx.unlisted.join(", ");
      box.appendChild(w);
    }
    if (idx.text) {
      const details = document.createElement("details");
      const summary = document.createElement("summary");
      summary.style.cursor = "pointer";
      summary.style.fontSize = "12px";
      summary.textContent = "查看索引正文";
      const pre = document.createElement("pre");
      pre.className = "mem-pre";
      pre.style.marginTop = "6px";
      pre.textContent = idx.text;
      details.appendChild(summary);
      details.appendChild(pre);
      box.appendChild(details);
    }
    parent.appendChild(box);
  }

  async function runManualDistill() {
    el.distillBtn.disabled = true;
    el.distillBtn.textContent = "提炼中…";
    el.distillFeedback.hidden = true;
    try {
      const res = await apiJson("./api/memory/distill", { method: "POST", body: "{}" });
      if (res.memory) renderMemory(res.memory);
      const r = res.result || {};
      el.distillFeedback.textContent = r.ran
        ? "已提炼 " + r.processed + " 条消息（写入 " + (r.written ? r.written.length : 0) + " 个文件）。"
        : "暂无需要提炼的新消息。";
      el.distillFeedback.hidden = false;
    } catch (err) {
      el.distillFeedback.textContent = "提炼失败：" + (err && err.message ? err.message : String(err));
      el.distillFeedback.hidden = false;
    } finally {
      el.distillBtn.disabled = false;
      el.distillBtn.textContent = "立即 Distill";
    }
  }

  async function runColdSearch(event) {
    event.preventDefault();
    const q = el.coldQuery.value.trim();
    if (!q) return;
    const params = new URLSearchParams({ q });
    if (el.coldSince.value.trim()) params.set("since", el.coldSince.value.trim());
    if (el.coldUntil.value.trim()) params.set("until", el.coldUntil.value.trim());
    el.coldResults.textContent = "";
    const loading = document.createElement("p");
    loading.className = "muted small-note";
    loading.textContent = "检索中…";
    el.coldResults.appendChild(loading);
    try {
      const data = await apiJson("./api/memory/cold?" + params.toString());
      el.coldResults.textContent = "";
      if (data.note) {
        const note = document.createElement("p");
        note.className = "muted small-note";
        note.textContent = data.note;
        el.coldResults.appendChild(note);
        return;
      }
      if (!data.hits || data.hits.length === 0) {
        const empty = document.createElement("p");
        empty.className = "muted small-note";
        empty.textContent = "没有匹配的历史消息。";
        el.coldResults.appendChild(empty);
        return;
      }
      for (const hit of data.hits) {
        const card = document.createElement("div");
        card.className = "cold-hit";
        const meta = document.createElement("div");
        meta.className = "cold-hit-meta";
        const who = hit.fromMe ? state.botName : (hit.personName || hit.person || "用户");
        meta.textContent = formatDateTime(hit.at) + " · " + (hit.placeName || hit.channel) + " · " + who;
        const body = document.createElement("div");
        body.className = "cold-hit-text";
        body.textContent = hit.text;
        card.appendChild(meta);
        card.appendChild(body);
        el.coldResults.appendChild(card);
      }
    } catch (err) {
      el.coldResults.textContent = "";
      const p = document.createElement("p");
      p.className = "muted small-note";
      p.textContent = "检索失败：" + (err && err.message ? err.message : String(err));
      el.coldResults.appendChild(p);
    }
  }

  // ---- Helpers ----
  function isNearBottom() {
    const s = el.timelineScroll;
    return s.scrollHeight - s.scrollTop - s.clientHeight < 90;
  }

  function scrollToBottom() {
    el.timelineScroll.scrollTop = el.timelineScroll.scrollHeight;
    el.jumpLatest.hidden = true;
  }

  function openLightbox(src, alt) {
    el.lightboxImg.src = src;
    el.lightboxImg.alt = alt;
    el.lightbox.hidden = false;
  }

  function dayKey(ms) {
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, "0");
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  }

  function formatDayLabel(day) {
    const now = dayKey(Date.now());
    const yest = dayKey(Date.now() - 86400000);
    if (day === now) return "今天";
    if (day === yest) return "昨天";
    return day;
  }

  function formatClock(ms) {
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, "0");
    return pad(d.getHours()) + ":" + pad(d.getMinutes());
  }

  function formatDateTime(ms) {
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, "0");
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
  }

  function formatBytes(b) {
    if (b < 1024) return b + " B";
    if (b < 1048576) return Math.round(b / 1024) + " KB";
    return (b / 1048576).toFixed(1) + " MB";
  }

  // ---- Event Wiring ----
  el.authForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    el.authError.hidden = true;
    try {
      await apiJson("./api/auth", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: el.authToken.value.trim() }),
      });
      el.authToken.value = "";
      await bootstrap();
    } catch (err) {
      el.authError.textContent = err && err.message ? err.message : "认证失败";
      el.authError.hidden = false;
    }
  });

  el.themeBtn.addEventListener("click", cycleTheme);
  el.notifyBtn.addEventListener("click", () => void toggleNotify());
  el.drawerToggle.addEventListener("click", () => setDrawerOpen(el.drawer.hidden));
  el.drawerCloseBtn.addEventListener("click", () => setDrawerOpen(false));
  el.memoryRefreshBtn.addEventListener("click", () => void loadMemory());
  el.distillBtn.addEventListener("click", () => void runManualDistill());
  el.coldForm.addEventListener("submit", (e) => void runColdSearch(e));

  for (const btn of [el.scopeWeb, el.scopeAll]) {
    btn.addEventListener("click", () => {
      const next = btn.dataset.scope;
      if (!next || next === state.scope) return;
      state.scope = next;
      el.scopeWeb.classList.toggle("is-active", next === "web");
      el.scopeAll.classList.toggle("is-active", next === "all");
      void loadHistory(true);
    });
  }

  el.loadOlderBtn.addEventListener("click", () => void loadHistory(false));
  el.jumpLatest.addEventListener("click", scrollToBottom);
  el.timelineScroll.addEventListener("scroll", () => {
    el.jumpLatest.hidden = isNearBottom();
  });

  el.attachBtn.addEventListener("click", () => el.fileInput.click());
  el.fileInput.addEventListener("change", () => {
    void uploadFiles(el.fileInput.files);
    el.fileInput.value = "";
  });

  el.composerInput.addEventListener("input", syncComposer);
  el.composerInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendCurrentMessage();
    }
  });
  el.composerInput.addEventListener("paste", (e) => {
    const items = e.clipboardData && e.clipboardData.items ? Array.from(e.clipboardData.items) : [];
    const files = items.filter((item) => item.kind === "file").map((item) => item.getAsFile()).filter(Boolean);
    if (files.length > 0) {
      e.preventDefault();
      void uploadFiles(files);
    }
  });

  el.chatPane.addEventListener("dragover", (e) => {
    e.preventDefault();
    el.chatPane.classList.add("is-dragover");
  });
  el.chatPane.addEventListener("dragleave", (e) => {
    if (!el.chatPane.contains(e.relatedTarget)) el.chatPane.classList.remove("is-dragover");
  });
  el.chatPane.addEventListener("drop", (e) => {
    e.preventDefault();
    el.chatPane.classList.remove("is-dragover");
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      void uploadFiles(e.dataTransfer.files);
    }
  });

  el.sendBtn.addEventListener("click", sendCurrentMessage);
  el.lightboxClose.addEventListener("click", () => (el.lightbox.hidden = true));
  el.lightbox.addEventListener("click", (e) => {
    if (e.target === el.lightbox) el.lightbox.hidden = true;
  });

  void bootstrap();
})();
