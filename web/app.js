/* 一起观影 · 前端
 * 纯原生 JS：片库 → 建会话 → 播放 → 心跳/轮询 → 弹幕式 AI 点评。
 */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);

  const el = {
    aiDot: $("aiDot"),
    aiState: $("aiState"),
    brandSub: $("brandSub"),
    btnSettings: $("btnSettings"),
    btnRefresh: $("btnRefresh"),
    search: $("search"),
    libList: $("libList"),
    btnLocal: $("btnLocal"),
    btnExternal: $("btnExternal"),
    localFile: $("localFile"),
    localSub: $("localSub"),
    screen: $("screen"),
    video: $("video"),
    placeholder: $("placeholder"),
    subtitleLayer: $("subtitleLayer"),
    subtitleText: $("subtitleText"),
    subStatus: $("subStatus"),
    thinking: $("thinking"),
    remuxBar: $("remuxBar"),
    remuxPlay: $("remuxPlay"),
    remuxClock: $("remuxClock"),
    remuxJump: $("remuxJump"),
    remuxJumpGo: $("remuxJumpGo"),
    remuxFull: $("remuxFull"),
    externalPanel: $("externalPanel"),
    extClock: $("extClock"),
    extMovie: $("extMovie"),
    extStart: $("extStart"),
    extPause: $("extPause"),
    extMinus: $("extMinus"),
    extPlus: $("extPlus"),
    nowTitle: $("nowTitle"),
    nowMeta: $("nowMeta"),
    btnEnd: $("btnEnd"),
    btnSubtitle: $("btnSubtitle"),
    btnRefetch: $("btnRefetch"),
    btnSubInfo: $("btnSubInfo"),
    btnDiagCopy: $("btnDiagCopy"),
    btnLook: $("btnLook"),
    subtitleTip: $("subtitleTip"),
    noteList: $("noteList"),
    noteCount: $("noteCount"),
    chatForm: $("chatForm"),
    chatInput: $("chatInput"),
    settingsModal: $("settingsModal"),
    btnCloseSettings: $("btnCloseSettings"),
    intervalRange: $("intervalRange"),
    intervalValue: $("intervalValue"),
    visionToggle: $("visionToggle"),
    btnSaveSettings: $("btnSaveSettings"),
    toasts: $("toasts"),
  };

  const state = {
    meta: null,
    library: [],
    activeMovieId: "",
    session: null,
    lastId: 0,
    playback: "none",
    baseOffset: 0,
    settings: { interval: 90, vision: true },
    defaults: { interval: 90, vision: true },
    lastFrameAt: 0,
    tickTimer: null,
    pollTimer: null,
    clockTimer: null,
    subTimer: null,
    subTries: 0,
    localFile: null,
    subWorker: null,
    subJob: 0,
    cues: [],
    cuesName: "",
    cueActive: "",
    cueTimer: null,
    diag: { lines: [], workerUsed: null, error: "" },
    localUrl: "",
    subWatchdog: null,
    ext: { running: false, base: 0, startedAt: 0 },
    danmakuQueue: [],
    danmakuTimer: null,
    currentDanmaku: null,
    priming: false,
  };

  const canvas = document.createElement("canvas");
  const canvasCtx = canvas.getContext("2d");

  // ------------------------------------------------------------------ 工具
  function pad(n) {
    return String(n).padStart(2, "0");
  }

  function fmt(seconds, withHours = false) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return withHours || h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  function parseClock(text) {
    const raw = String(text || "").trim();
    if (!raw) return null;
    const parts = raw.split(":").map((part) => Number(part));
    if (!parts.length || parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
    let seconds = 0;
    for (const part of parts) seconds = seconds * 60 + part;
    return seconds;
  }

  function toast(message, isError = false, timeout = 4200) {
    if (!message) return;
    const node = document.createElement("div");
    node.className = "toast" + (isError ? " error" : "");
    node.textContent = message;
    el.toasts.appendChild(node);
    setTimeout(() => {
      node.style.opacity = "0";
      node.style.transition = "opacity .3s ease";
      setTimeout(() => node.remove(), 320);
    }, timeout);
  }

  async function api(path, options = {}) {
    const init = { method: options.method || "GET", headers: {} };
    if (options.body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }
    const response = await fetch(path, init);
    let data = {};
    try {
      data = await response.json();
    } catch (err) {
      data = {};
    }
    if (!response.ok) {
      const message = data && data.error ? data.error : `请求失败（${response.status}）`;
      throw new Error(message);
    }
    return data;
  }

  // ------------------------------------------------------------------ 片库
  async function loadLibrary(force = false) {
    try {
      const data = await api(`/api/library${force ? "?force=1" : ""}`);
      state.library = data.items || [];
      renderLibrary();
      if (data.errors && data.errors.length) {
        toast(data.errors.join("；"), true, 7000);
      }
    } catch (err) {
      el.libList.innerHTML = `<div class="empty">片库读取失败：${escapeHtml(err.message)}</div>`;
    }
  }

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderLibrary() {
    const keyword = (el.search.value || "").trim().toLowerCase();
    const items = state.library.filter((item) => {
      if (!keyword) return true;
      return (
        (item.title || "").toLowerCase().includes(keyword) ||
        (item.folder || "").toLowerCase().includes(keyword)
      );
    });

    if (!items.length) {
      el.libList.innerHTML = `<div class="empty">${
        state.library.length
          ? "没有匹配的片子"
          : "片库是空的。请在插件配置 media_dirs 里填写 NAS 上的电影目录"
      }</div>`;
      return;
    }

    const frag = document.createDocumentFragment();
    for (const item of items) {
      const card = document.createElement("div");
      card.className = "movie" + (item.id === state.activeMovieId ? " active" : "");
      card.dataset.id = item.id;
      const chips = [
        `<span class="chip">${escapeHtml(item.format || "")}</span>`,
        `<span class="chip">${escapeHtml(item.size_h || "")}</span>`,
        item.has_sub
          ? `<span class="chip good">字幕</span>`
          : `<span class="chip warn">无字幕</span>`,
      ];
      if (item.year) chips.push(`<span class="chip">${escapeHtml(item.year)}</span>`);
      card.innerHTML = `
        <div class="movie-title">${escapeHtml(item.title || "未命名")}</div>
        <div class="movie-meta">${chips.join("")}</div>`;
      card.addEventListener("click", () => startNas(item));
      frag.appendChild(card);
    }
    el.libList.innerHTML = "";
    el.libList.appendChild(frag);
  }

  // ------------------------------------------------------------------ 会话
  async function startNas(item) {
    try {
      const info = await api("/api/session", {
        method: "POST",
        body: {
          source: "nas",
          movie_id: item.id,
          settings: { interval: state.settings.interval, vision: state.settings.vision },
        },
      });
      state.activeMovieId = item.id;
      renderLibrary();
      await attach(info, { autoplay: true });
      if (info.playback === "unsupported") {
        toast(
          "这个容器浏览器不能直接播放。可以在插件配置里把 ffmpeg_mode 设为 remux/transcode，或先把片子转成 mp4。",
          true,
          8000
        );
      }
    } catch (err) {
      toast(`开始播放失败：${err.message}`, true);
    }
  }

  async function startLocal(file) {
    try {
      const title = file.name.replace(/\.[^.]+$/, "");
      const info = await api("/api/session", {
        method: "POST",
        body: {
          source: "local",
          title,
          settings: { interval: state.settings.interval, vision: state.settings.vision },
        },
      });
      if (state.localUrl) URL.revokeObjectURL(state.localUrl);
      state.localUrl = URL.createObjectURL(file);
      state.localFile = file;
      await attach(info, { src: state.localUrl, autoplay: true, file });
      el.btnSubtitle.hidden = false;
      toast(
        "本地文件模式：浏览器正在扫描这个 MKV 的字幕轨，大文件可能要几十秒，看左上角进度。",
        false,
        7000
      );
    } catch (err) {
      toast(`打开本地文件失败：${err.message}`, true);
    }
  }

  async function startExternal() {
    await prepareExternal();
  }

  /** 外部播放器：先选参考片源（用于读字幕），点开始再真正建会话。 */
  async function prepareExternal() {
    if (state.session) {
      await endSession();
    }
    stopTimers();
    resetMedia();
    state.ext = { running: false, base: 0, startedAt: 0 };
    el.nowTitle.textContent = "外部播放器模式";
    el.nowMeta.textContent = "选一部参考片源，AI 靠它的字幕陪你聊";
    el.btnEnd.hidden = true;
    el.btnSubtitle.hidden = true;
    el.placeholder.hidden = true;
    el.screen.hidden = true;
    el.externalPanel.hidden = false;
    el.extClock.textContent = "00:00";
    populateExtMovies("");
  }

  function populateExtMovies(selectedId) {
    if (!el.extMovie) return;
    const current = selectedId || el.extMovie.value || "";
    el.extMovie.innerHTML = "";
    const none = document.createElement("option");
    none.value = "";
    none.textContent = "不选（没有字幕，AI 只能陪你聊天）";
    el.extMovie.appendChild(none);
    for (const item of state.library) {
      const option = document.createElement("option");
      option.value = item.id;
      option.textContent = `${item.title}${item.has_sub ? "（有字幕）" : ""}`;
      el.extMovie.appendChild(option);
    }
    el.extMovie.value = current || "";
  }

  async function beginExternalSync() {
    if (!state.session || state.session.source !== "external") {
      const movieId = el.extMovie ? el.extMovie.value : "";
      const movie = state.library.find((item) => item.id === movieId);
      try {
        const info = await api("/api/session", {
          method: "POST",
          body: {
            source: "external",
            movie_id: movieId || "",
            title: movie ? movie.title : "外部播放器",
            settings: { interval: state.settings.interval, vision: state.settings.vision },
          },
        });
        await attach(info);
      } catch (err) {
        toast(`创建观影会话失败：${err.message}`, true);
        return;
      }
    }
    if (!state.ext.running) {
      state.ext.running = true;
      state.ext.startedAt = performance.now();
    }
    updateExtClock();
  }

  async function resumeSession(sessionId) {
    try {
      const info = await api(`/api/session/${sessionId}`);
      if (info.ended) {
        toast("这场观影已经结束了，重新挑一部吧。");
        return;
      }
      if (info.source === "local") {
        toast("本地文件无法在刷新后恢复，请重新选择文件。");
        return;
      }
      await attach(info, { autoplay: false });
    } catch (err) {
      toast(`恢复观影会话失败：${err.message}`, true);
    }
  }

  async function attach(info, options = {}) {
    const localFile = options.file || state.localFile || null;
    if (state.session && state.session.id !== info.id) {
      api(`/api/session/${state.session.id}/end`, { method: "POST" }).catch(() => {});
    }
    stopTimers();
    resetMedia();
    state.localFile = info.source === "local" ? localFile : null;

    state.session = info;
    state.lastId = 0;
    state.baseOffset = 0;
    state.playback = info.playback || "none";
    state.settings.interval = Number(info.settings?.interval || state.defaults.interval);
    state.settings.vision = Boolean(info.settings?.vision ?? state.defaults.vision);
    state.ext = { running: false, base: 0, startedAt: 0 };

    el.noteList.innerHTML = "";
    el.noteCount.textContent = "0";
    el.nowTitle.textContent = info.title || "未命名影片";
    el.nowMeta.textContent = metaLine(info);
    el.btnEnd.hidden = false;
    el.btnSubtitle.hidden = !(info.source === "local" || !info.has_sub);
    el.btnSubInfo.hidden = Boolean(info.has_sub);
    el.btnRefetch.hidden = Boolean(info.has_sub);
    el.btnLook.hidden = info.source === "external";
    el.subtitleTip.hidden = true;
    el.subtitleTip.innerHTML = "";
    setSubStatus("");
    el.placeholder.hidden = true;
    el.externalPanel.hidden = true;
    el.remuxBar.hidden = true;
    el.screen.hidden = false;
    setAiState("观影中", "live");

    if (info.source === "external") {
      showExternal(info.movie_id);
    } else if (options.src) {
      el.video.src = options.src;
      mountVideo(info);
      maybeAutoplay(options.autoplay);
    } else if (
      info.playback === "direct" ||
      info.playback === "remux" ||
      info.playback === "remote"
    ) {
      const suffix = info.playback === "remux" ? "?t=0" : "";
      el.video.src = `/api/stream/${info.id}${suffix}`;
      mountVideo(info);
      maybeAutoplay(options.autoplay);
    } else {
      showUnsupported();
    }

    await primeHistory();
    startTimers();
    startSubtitleRender();
    if (info.source === "local") {
      // 本地文件：服务器看不到它，只能让浏览器自己把字幕轨抽出来
      const file = state.localFile || localFile;
      if (file) extractLocalSubtitles(file);
      else setSubStatus("刷新后浏览器拿不到本地文件了，请重新选择文件。", "warn");
    } else if (info.has_sub) {
      await fetchCues(info);
    } else {
      setSubStatus("这场还没字幕，正在后台抓…", "busy");
      api(`/api/session/${info.id}/fetch-subtitle`, { method: "POST" }).catch(() => {});
      startSubtitleWatchdog(info.id);
    }
  }

  // ------------------------------------------------------------ 字幕（页面自绘）
  // 不依赖 <video> 里的 <track>：浏览器对内嵌字幕轨的支持很有限，MKV 的轨更是
  // 完全不认。拿到时间轴以后自己往 DOM 上画，能不能看见就不再靠运气了。
  function setSubStatus(text, mode) {
    if (!el.subStatus) return;
    if (!text) {
      el.subStatus.hidden = true;
      el.subStatus.textContent = "";
      el.subStatus.className = "sub-status";
      return;
    }
    el.subStatus.textContent = text;
    el.subStatus.className = "sub-status" + (mode ? ` ${mode}` : "");
    el.subStatus.hidden = false;
  }

  /** 诊断记录：出问题时把整条链路留痕，方便「复制诊断」一次性看全。 */
  function recordDiag(line) {
    if (!line) return;
    state.diag.lines.push(`${new Date().toLocaleTimeString()} ${line}`);
    if (state.diag.lines.length > 40) state.diag.lines.shift();
  }

  /** 把整条字幕链路打包复制：以后排查不用靠猜。 */
  async function copyDiagnostics() {
    const session = state.session;
    const lines = [
      "一起观影 · 字幕诊断（v1.7.6）",
      `页面地址：${location.href}`,
      `浏览器：${navigator.userAgent}`,
      `Worker 支持：${typeof Worker !== "undefined" ? "有" : "无"} · 实际使用：${state.diag.workerUsed || "未开始"}`,
      `当前影片：${session ? session.title : "无"} · 模式：${session ? session.source : "-"}`,
      `字幕条数：${state.cues.length} · 字幕名：${state.cuesName || "无"}`,
      `解析错误：${state.diag.error || "无"}`,
      `链路记录：\n${(state.diag.lines || []).join("\n") || "（还没有任何记录）"}`,
    ];
    const text = lines.join("\n");
    try {
      await navigator.clipboard.writeText(text);
      toast("诊断信息已复制，直接粘贴发给 AI 就行。");
      return;
    } catch (err) {
      /* 老浏览器没有 clipboard API，退回选中文本 */
    }
    const box = document.createElement("textarea");
    box.value = text;
    box.style.position = "fixed";
    box.style.opacity = "0";
    document.body.appendChild(box);
    box.select();
    let copied = false;
    try {
      copied = document.execCommand("copy");
    } catch (err) {
      copied = false;
    }
    box.remove();
    if (copied) toast("诊断信息已复制，直接粘贴发给 AI 就行。");
    else toast("复制失败，诊断内容已显示在弹出的文本框里。", true);
  }

  function setCues(cues, name) {
    const list = [];
    for (const cue of Array.isArray(cues) ? cues : []) {
      const start = Number(cue && cue.s);
      const end = Number(cue && cue.e);
      const text = cue && cue.t ? String(cue.t).trim() : "";
      if (!text || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
      list.push({ s: start, e: end, t: text });
    }
    list.sort((a, b) => a.s - b.s);
    state.cues = list;
    state.cuesName = name || "";
    state.cueActive = "";
    if (el.subtitleText) el.subtitleText.textContent = "";
    return list.length;
  }

  function clearCues() {
    return setCues([], "");
  }

  /** 边扫边显示：Worker 每凑够一批台词就先送过来，不用等整部片子扫完。 */
  function appendCues(cues) {
    const list = [];
    for (const cue of Array.isArray(cues) ? cues : []) {
      const start = Number(cue && cue.s);
      const end = Number(cue && cue.e);
      const text = cue && cue.t ? String(cue.t).trim() : "";
      if (!text || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
      list.push({ s: start, e: end, t: text });
    }
    if (!list.length) return state.cues.length;
    const last = state.cues[state.cues.length - 1];
    if (last && list[0].s < last.s) {
      state.cues = state.cues.concat(list).sort((a, b) => a.s - b.s);
    } else {
      state.cues = state.cues.concat(list);
    }
    state.cueActive = "";
    return state.cues.length;
  }

  /** 二分 + 扫描：取出此刻该显示的台词（两条重叠时都显示）。 */
  function cueTextAt(seconds) {
    const cues = state.cues;
    if (!cues.length) return "";
    const t = Number(seconds) || 0;
    let lo = 0;
    let hi = cues.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].e <= t) lo = mid + 1;
      else hi = mid;
    }
    let text = "";
    for (let i = lo; i < cues.length; i += 1) {
      const cue = cues[i];
      if (cue.s > t + 0.001) break;
      if (cue.e <= t) continue;
      text = text ? `${text}\n${cue.t}` : cue.t;
    }
    return text;
  }

  // 用定时器而不是 requestAnimationFrame：字幕 5 帧/秒足够，
  // 但 rAF 在后台标签页会被完全暂停，切走再切回来字幕会停在老台词上。
  // 内联样式兜底：就算 style.css 整个没被老内核解析，字幕也照样画在画面上。
  const INLINE_SUB_STYLE = [
    "position:absolute",
    "display:flex",
    "align-items:flex-end",
    "justify-content:center",
    "transform:none",
    "margin:0",
    "color:#fff",
    "white-space:pre-line",
    "font-size:22px",
    "font-weight:600",
    "z-index:9",
    "text-shadow:0 2px 6px rgba(0,0,0,.95),1px 1px 0 #000,-1px 1px 0 #000,1px -1px 0 #000,-1px -1px 0 #000",
    "pointer-events:none",
  ].join(";");

  /** 字幕框 = 视频实际显示区（object-fit:contain 有黑边也不跑偏），
   *  flex 把文字钉在框底、水平居中。 */
  function positionSubtitleBox() {
    if (!el.subtitleText || !el.video || !el.screen) return;
    const v = el.video.getBoundingClientRect();
    const s = el.screen.getBoundingClientRect();
    if (!v.width || !s.width) return;
    el.subtitleText.style.left = Math.max(0, v.left - s.left) + "px";
    el.subtitleText.style.top = Math.max(0, v.top - s.top) + "px";
    el.subtitleText.style.width = v.width + "px";
    el.subtitleText.style.height = v.height + "px";
    el.subtitleText.style.right = "auto";
    el.subtitleText.style.bottom = "auto";
    // 电影字幕的位置：底部往上留一点边距，不贴死边
    el.subtitleText.style.paddingBottom = Math.max(8, Math.round(v.height * 0.035)) + "px";
  }

  function renderSubtitleFrame() {
    const session = state.session;
    if (!session || session.source === "external") return;
    const text = cueTextAt(getPosition());
    if (text !== state.cueActive) {
      state.cueActive = text;
      if (el.subtitleText) {
        el.subtitleText.textContent = text;
        el.subtitleText.style.cssText = INLINE_SUB_STYLE;
        positionSubtitleBox();
      }
      return;
    }
    positionSubtitleBox();
  }

  function startSubtitleRender() {
    if (state.cueTimer) return;
    state.cueTimer = setInterval(renderSubtitleFrame, 180);
    renderSubtitleFrame();
  }

  function stopSubtitleRender() {
    if (state.cueTimer) clearInterval(state.cueTimer);
    state.cueTimer = null;
    state.cueActive = "";
    if (el.subtitleText) el.subtitleText.textContent = "";
  }

  /** 从服务器拉时间轴（NAS 片源 / 媒体服务器片源走这条）。 */
  async function fetchCues(session) {
    if (!session || session.source === "external") return 0;
    try {
      const data = await api(`/api/session/${session.id}/cues`);
      const count = setCues(data.cues, data.name);
      if (count) setSubStatus(`字幕 ${count} 条 · ${data.name || "已加载"}`, "ok");
      return count;
    } catch (err) {
      return 0;
    }
  }

  // ------------------------------------------------------------ 本地文件字幕
  /** 用 fetch + Blob 造 Worker：路径 404、MIME 不对都不会静默失败。 */
  function buildWorker(url) {
    return new Promise((resolve) => {
      let worker;
      try {
        worker = new Worker(url);
      } catch (err) {
        resolve(null);
        return;
      }
      let settled = false;
      const timer = setTimeout(() => finish(false), 6000);
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.removeEventListener("message", onMessage);
        worker.removeEventListener("error", onError);
        if (!ok) {
          try {
            worker.terminate();
          } catch (err) {
            /* ignore */
          }
          resolve(null);
          return;
        }
        worker.onmessage = onSubWorkerMessage;
        worker.onerror = onWorkerCrash;
        resolve(worker);
      };
      const onMessage = (event) => {
        if (event.data && event.data.type === "pong") finish(true);
      };
      const onError = () => finish(false);
      worker.addEventListener("message", onMessage);
      worker.addEventListener("error", onError);
      try {
        worker.postMessage({ type: "ping" });
      } catch (err) {
        finish(false);
      }
    });
  }

  async function getSubWorker() {
    if (state.subWorker) return state.subWorker;
    if (typeof Worker === "undefined") return null;
    const candidates = [];
    try {
      const response = await fetch(`/static/subtitle-worker.js?v=${Date.now()}`, {
        cache: "no-cache",
      });
      if (response.ok) {
        const code = await response.text();
        if (code.length > 2000) {
          candidates.push(
            URL.createObjectURL(new Blob([code], { type: "text/javascript" }))
          );
        }
      }
    } catch (err) {
      /* 交给下面的直连兜底 */
    }
    candidates.push("/static/subtitle-worker.js");
    for (const url of candidates) {
      const worker = await buildWorker(url);
      if (worker) {
        state.subWorker = worker;
        return worker;
      }
    }
    return null;
  }

  function onWorkerCrash(event) {
    if (event && event.preventDefault) event.preventDefault();
    recordDiag(`Worker 崩溃：${event && event.message ? event.message : "未知错误"}`);
    try {
      if (state.subWorker) state.subWorker.terminate();
    } catch (err) {
      /* ignore */
    }
    state.subWorker = null;
    setSubStatus("字幕提取线程出错了，可以点「加载字幕」手动选文件。", "warn");
  }

  function cancelLocalSubtitleJob() {
    state.subJob += 1;
    if (state.subWatchdog) {
      clearTimeout(state.subWatchdog);
      state.subWatchdog = null;
    }
    if (state.subWorker) {
      try {
        state.subWorker.postMessage({ type: "cancel" });
      } catch (err) {
        /* Worker 已经没了就算了 */
      }
    }
    clearCues();
  }

  async function extractLocalSubtitles(file) {
    const session = state.session;
    if (!session || !file) return;
    state.subJob += 1;
    const jobId = state.subJob;
    clearCues();
    setSubStatus("正在打开影片、解析容器…", "busy");
    recordDiag(
      `开始：${file.name} · ${(file.size / 1048576).toFixed(1)} MB · ${file.type || "未知类型"}`
    );
    // 看门狗：Worker 建起来了却一声不吭（被浏览器策略拦在半路）时，
    // 90 秒还没有任何进展就杀掉它、改走主线程，别让用户干等。
    state.subWatchdog = setTimeout(() => {
      if (state.subJob !== jobId || state.session !== session) return;
      if (state.cues.length) return;
      if (state.diag.workerUsed !== "worker") return;
      recordDiag("看门狗：90 秒没有任何进展，Worker 疑似被浏览器拦了，改走主线程");
      if (state.subWorker) {
        try {
          state.subWorker.terminate();
        } catch (err) {
          /* ignore */
        }
        state.subWorker = null;
      }
      runMainThreadExtraction(window.__watchSubtitleExtract, file, jobId);
    }, 90000);
    const worker = await getSubWorker();
    if (worker) {
      state.diag.workerUsed = "worker";
      if (jobId !== state.subJob || state.session !== session) return;
      try {
        worker.postMessage({ type: "extract", id: jobId, file });
      } catch (err) {
        setSubStatus(`字幕提取失败：${err.message}`, "warn");
      }
      return;
    }
    // Worker 建不起来（被代理 / CSP / 浏览器策略拦了）：退回页面主线程解析。
    // extractFromFile 本身是异步的（每次读字节都会让出事件循环），不会把页面冻死。
    const fallback = await loadFallbackScript();
    if (!fallback) {
      state.diag.workerUsed = "none";
      setSubStatus(
        "这个浏览器没法解析影片字幕（后台线程被拦了），请点「加载字幕」手动选 srt/ass。",
        "warn"
      );
      return;
    }
    state.diag.workerUsed = "main-thread";
    setSubStatus("后台线程被拦了，改在页面里解析（进度条照旧）…", "busy");
    if (jobId !== state.subJob || state.session !== session) return;
    runMainThreadExtraction(fallback, file, jobId);
  }

  /** 用 <script> 标签把解析器加载进页面：Worker 不可用时的第二选择。 */
  function loadFallbackScript() {
    return new Promise((resolve) => {
      if (window.__watchSubtitleExtract) return resolve(window.__watchSubtitleExtract);
      const script = document.createElement("script");
      script.src = `/static/subtitle-worker.js?v=${Date.now()}`;
      script.onload = () => resolve(window.__watchSubtitleExtract || null);
      script.onerror = () => resolve(null);
      document.head.appendChild(script);
      setTimeout(() => resolve(window.__watchSubtitleExtract || null), 8000);
    });
  }

  async function runMainThreadExtraction(api, file, jobId) {
    const started = Date.now();
    const report = (ratio, stage, src, cueCount) => {
      const percent = Math.round(Math.max(0, Math.min(1, Number(ratio) || 0)) * 100);
      handleExtractionData({
        type: "progress",
        id: jobId,
        percent,
        stage,
        stats: src ? src.stats() : null,
        cues: cueCount || 0,
      });
    };
    const onCues = (batch) => {
      handleExtractionData({ type: "cues", id: jobId, cues: batch, count: batch.length });
    };
    try {
      const result = await api.extractFromFile(file, report, onCues);
      handleExtractionData({
        type: "done",
        id: jobId,
        cues: result.cues,
        track: result.track,
        tracks: result.tracks,
        reason: result.reason,
        elapsed: Date.now() - started,
      });
    } catch (err) {
      handleExtractionData({
        type: "error",
        id: jobId,
        message: String((err && err.message) || err),
      });
    }
  }

  function handleExtractionData(data) {
    if (state.subWatchdog) {
      clearTimeout(state.subWatchdog);
      state.subWatchdog = null;
    }
    if (data.id !== state.subJob) return; // 上一部片子的结果，丢掉
    const session = state.session;
    if (!session) return;
    if (data.type === "progress") {
      const stage =
        data.stage === "open"
          ? "打开文件"
          : data.stage === "tracks"
            ? "读取轨道"
            : data.stage === "索引"
              ? "按索引跳转"
              : "扫描分块";
      const stats = data.stats || {};
      const read = stats.bytes > 0 ? ` · 已读 ${Math.round(stats.bytes / 1048576)} MB` : "";
      const percent = Math.max(0, Math.min(100, Math.round(data.percent || 0)));
      const got = data.cues > 0 ? ` · 已找到 ${data.cues} 条` : "";
      setSubStatus(`提取字幕：${stage} ${percent}%${read}${got}`, "busy");
      recordDiag(
        `${stage} ${percent}% · 读 ${stats.reads || 0} 次 / ${
          stats.bytes ? (stats.bytes / 1048576).toFixed(1) : 0
        } MB · 找到 ${data.cues || 0} 条`
      );
      return;
    }
    if (data.type === "cues") {
      const total = appendCues(data.cues);
      if (total) {
        setSubStatus(`提取字幕：已找到 ${total} 条，可以边看边等`, "busy");
        recordDiag(`批次 +${data.cues.length} 条，累计 ${total}`);
      }
      return;
    }
    if (data.type === "error") {
      state.diag.error = String(data.message || "");
      setSubStatus(`字幕提取失败：${data.message}`, "warn");
      recordDiag(`错误：${data.message}`);
      return;
    }
    if (data.type === "done") {
      recordDiag(`完成：${(data.cues || []).length} 条 · ${data.reason || "ok"}`);
      applyLocalCues(session, data);
    }
  }

  function onSubWorkerMessage(event) {
    const data = event.data || {};
    if (data.type === "pong") return;
    handleExtractionData(data);
  }

  async function applyLocalCues(session, data) {
    const cues = data.cues || [];
    const tracks = (data.tracks || []).map(
      (track) =>
        `${track.codec || "?"}${track.language ? "/" + track.language : ""}${
          track.bitmap ? "（图片字幕）" : ""
        }`
    );
    if (!cues.length) {
      // 边扫边送过来的那批也算数，别让已经能看到的字幕被清空
      if (state.cues.length) {
        setSubStatus(`提取中断，已抓到 ${state.cues.length} 条字幕`, "warn");
        return;
      }
      setSubStatus("影片里没找到可读的文本字幕", "warn");
      const lines = [data.reason || "没有从影片里提取到文本字幕"];
      if (tracks.length) lines.push("检测到的字幕轨：" + tracks.join("、"));
      lines.push("可以点「加载字幕」手动选一个 srt / ass 文件（字幕站下载的那种）。");
      renderSubtitleTip(lines);
      return;
    }
    const count = setCues(cues);
    session.has_sub = true;
    session.subtitle = `内嵌字幕（${count} 条）`;
    el.nowMeta.textContent = metaLine(session);
    el.btnSubInfo.hidden = true;
    el.btnRefetch.hidden = true;
    el.btnSubtitle.hidden = false;
    const cost = data.elapsed ? ` · 解析 ${(data.elapsed / 1000).toFixed(1)} 秒` : "";
    setSubStatus(`字幕已就位 · ${count} 条${cost}`, "ok");
    // 顺手回传给服务器，AI 也就能读到台词了
    try {
      const result = await api(`/api/session/${session.id}/subtitle`, {
        method: "POST",
        body: { text: cuesToSrt(cues), name: `${session.title || "本地影片"}.内嵌字幕.srt` },
      });
      toast(`已从影片里提取 ${result.count || count} 条字幕，AI 现在能读台词了。`, false, 6000);
    } catch (err) {
      toast(`字幕已经在网页里显示了，但没能回传给 AI（${err.message}）。`, true, 8000);
    }
  }

  function pad3(value) {
    return String(value).padStart(3, "0");
  }

  function clockSrt(seconds) {
    const total = Math.max(0, Math.round((Number(seconds) || 0) * 1000));
    const h = Math.floor(total / 3600000);
    const m = Math.floor((total % 3600000) / 60000);
    const s = Math.floor((total % 60000) / 1000);
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(
      2,
      "0"
    )},${pad3(total % 1000)}`;
  }

  function cuesToSrt(cues) {
    const lines = [];
    cues.forEach((cue, index) => {
      lines.push(String(index + 1));
      lines.push(`${clockSrt(cue.s)} --> ${clockSrt(cue.e)}`);
      lines.push(cue.t);
      lines.push("");
    });
    return lines.join("\n");
  }

  /**
   * 字幕守候：后台抓字幕可能要十几秒（媒体服务器要逐个轨号试），
   * 这里持续轮询直到拿到字幕，或者确认真的没有。
   */
  function startSubtitleWatchdog(sessionId) {
    stopSubtitleWatchdog();
    state.subTries = 0;
    const tick = async () => {
      const session = state.session;
      if (!session || session.id !== sessionId) return;
      if (session.has_sub) {
        stopSubtitleWatchdog();
        return;
      }
      state.subTries += 1;
      try {
        const info = await api(`/api/session/${session.id}`);
        if (info.has_sub) {
          await applySubtitle(session, info);
          stopSubtitleWatchdog();
          return;
        }
        if (info.subtitle_note) setSubStatus(`字幕：${info.subtitle_note}`, "busy");
      } catch (err) {
        /* 网络抖动就继续等 */
      }
      if (state.subTries >= 25) {
        setSubStatus("没抓到这个片子的字幕，点「字幕诊断」看原因。", "warn");
        showSubtitleInfo(true);
        return;
      }
      state.subTimer = setTimeout(tick, state.subTries < 6 ? 1500 : 3000);
    };
    state.subTimer = setTimeout(tick, 1500);
  }

  function stopSubtitleWatchdog() {
    if (state.subTimer) {
      clearTimeout(state.subTimer);
      state.subTimer = null;
    }
  }

  function applySubtitle(session, info) {
    session.has_sub = true;
    session.subtitle = info.subtitle || "媒体服务器字幕";
    el.nowMeta.textContent = metaLine(session);
    el.btnSubInfo.hidden = true;
    el.btnRefetch.hidden = true;
    renderSubtitleTip([]);
    toast(`字幕已加载：${session.subtitle}`);
    return fetchCues(session).then((count) => {
      if (!count) setSubStatus("服务器有字幕，但网页没取到时间轴，点「字幕诊断」看看。", "warn");
    });
  }

  function renderSubtitleTip(lines) {
    const items = (lines || []).filter(Boolean);
    el.subtitleTip.innerHTML = items.map((line) => `<div>${escapeHtml(line)}</div>`).join("");
    el.subtitleTip.hidden = !items.length;
  }

  function setSubtitleStatus(text) {
    renderSubtitleTip(text ? [text] : []);
  }

  /** 字幕诊断：把「为什么没有字幕」说清楚，别让人瞎猜。 */
  async function showSubtitleInfo(auto = false) {
    const session = state.session;
    if (!session) return;
    try {
      const info = await api(`/api/session/${session.id}/subtitle-info`);
      if (info.has_sub) {
        await applySubtitle(session, info);
        return;
      }
      const lines = [];
      if (info.hint) lines.push(info.hint);
      const tracks = info.embedded?.tracks || [];
      const textTracks = tracks.filter((track) => !track.bitmap);
      if (textTracks.length) {
        lines.push(
          "内嵌文本字幕轨：" +
            textTracks
              .map((track) => `${track.codec}${track.language ? "/" + track.language : ""}`)
              .join("、")
        );
      } else if (tracks.length) {
        lines.push("内嵌字幕轨：" + tracks.map((track) => track.codec).join("、") + "（图片字幕）");
      }
      if (info.sidecar?.found) lines.push(`外挂字幕：${info.sidecar.found}`);
      const attempts = info.media_server?.attempts || [];
      if (attempts.length) {
        lines.push(
          "媒体服务器抓字幕：" +
            attempts
              .slice(-6)
              .map((item) => `${item.step} → ${item.detail}`)
              .join("；")
        );
      }
      if (info.note) lines.push(`状态：${info.note}`);
      if (info.item?.remote) lines.push("片源来自媒体服务器，AstrBot 不一定能读到原始 MKV 文件。");
      if (session.source === "local") {
        lines.push("本地文件只在浏览器里解析，服务器看不到它；字幕条数看左上角状态。");
      }
      renderSubtitleTip(lines);
    } catch (err) {
      if (!auto) toast(`字幕诊断失败：${err.message}`, true);
    }
  }

  /** 手动重新抓一次字幕（绕过后台的失败缓存）。 */
  async function refetchSubtitle() {
    const session = state.session;
    if (!session) return;
    try {
      await api(`/api/session/${session.id}/fetch-subtitle?force=1`, { method: "POST" });
      setSubStatus("正在重新获取字幕…", "busy");
      startSubtitleWatchdog(session.id);
    } catch (err) {
      toast(`重新获取失败：${err.message}`, true);
    }
  }

  function mountVideo(info) {
    el.video.style.display = "";
    el.placeholder.hidden = true;
    el.externalPanel.hidden = true;
    el.screen.hidden = false;
    el.video.controls =
      info.playback === "direct" || info.playback === "remote" || info.source === "local";
    el.video.poster = info.poster || "";
    el.remuxBar.hidden = info.playback !== "remux";
    el.remuxPlay.textContent = "▶";
  }

  function maybeAutoplay(enabled) {
    if (!enabled) return;
    const promise = el.video.play();
    if (promise && promise.catch) {
      promise.catch(() => toast("浏览器拦截了自动播放，点一下播放按钮就好。"));
    }
  }

  function showUnsupported() {
    el.screen.hidden = false;
    el.placeholder.hidden = false;
    el.placeholder.querySelector("h3").textContent = "这个格式浏览器放不了";
    el.placeholder.querySelector("p").textContent =
      "MKV/AVI 这类容器需要 ffmpeg 转封装。打开插件配置，把 ffmpeg_mode 改成 remux（NAS 装了 ffmpeg），或先把片子转成 mp4。";
    el.placeholder.querySelector(".ph-tip").textContent = "也可以点左下角「用外部播放器」，用 PotPlayer 看，网页只负责同步进度。";
  }

  function showExternal(movieId) {
    el.screen.hidden = true;
    el.externalPanel.hidden = false;
    el.remuxBar.hidden = true;
    el.btnSubtitle.hidden = true;
    populateExtMovies(movieId || "");
    updateExtClock();
  }

  function resetMedia() {
    cancelLocalSubtitleJob();
    stopSubtitleRender();
    setSubStatus("");
    try {
      el.video.pause();
    } catch (err) {
      /* ignore */
    }
    for (const track of Array.from(el.video.querySelectorAll("track"))) track.remove();
    el.video.removeAttribute("src");
    el.video.removeAttribute("poster");
    el.video.load();
    el.video.style.display = "";
    el.remuxBar.hidden = true;
    el.subtitleLayer.innerHTML = "";
    el.thinking.hidden = true;
    if (state.danmakuTimer) clearTimeout(state.danmakuTimer);
    state.danmakuTimer = null;
    state.currentDanmaku = null;
    state.danmakuQueue = [];
  }

  function metaLine(info) {
    const bits = [];
    if (info.remote) {
      bits.push(info.source_kind === "emby" ? "Emby 片源" : "Jellyfin 片源");
    } else {
      bits.push(
        info.source === "nas"
          ? "NAS 片源"
          : info.source === "local"
            ? "本地文件"
            : "外部播放器"
      );
    }
    bits.push(info.has_sub ? `字幕 ${info.subtitle || "已加载"}` : "无字幕");
    if (info.playback === "remux") bits.push("ffmpeg 转封装");
    if (info.linked_chat) bits.push("已连接聊天");
    return bits.join(" · ");
  }

  // ------------------------------------------------------------------ 播放
  function getPosition() {
    if (!state.session) return 0;
    if (state.session.source === "external") {
      const extra = state.ext.running ? (performance.now() - state.ext.startedAt) / 1000 : 0;
      return state.ext.base + extra;
    }
    if (!el.video.getAttribute("src")) return 0;
    return state.baseOffset + (Number(el.video.currentTime) || 0);
  }

  function isPlaying() {
    if (!state.session) return false;
    if (state.session.source === "external") return state.ext.running;
    return Boolean(el.video.getAttribute("src")) && !el.video.paused && !el.video.ended;
  }

  function getDuration() {
    if (!state.session || state.session.source === "external") return null;
    const duration = Number(el.video.duration);
    if (!Number.isFinite(duration) || duration <= 0) return null;
    return duration;
  }

  async function seekTo(seconds) {
    if (!state.session) return;
    const target = Math.max(0, Number(seconds) || 0);
    if (state.session.source === "external") {
      state.ext.base = target;
      state.ext.startedAt = performance.now();
      updateExtClock();
      return;
    }
    if (state.playback === "remux") {
      reloadRemux(target);
      return;
    }
    if (!el.video.getAttribute("src")) return;
    try {
      el.video.currentTime = target;
    } catch (err) {
      toast("这个进度跳不过去，换个位置试试。", true);
    }
  }

  function reloadRemux(seconds) {
    if (!state.session) return;
    const target = Math.max(0, Number(seconds) || 0);
    state.baseOffset = target;
    el.video.src = `/api/stream/${state.session.id}?t=${target}`;
    el.video.load();
    el.video.play().catch(() => {});
  }

  // ------------------------------------------------------------------ 循环
  function startTimers() {
    stopTimers();
    state.tickTimer = setInterval(tick, 2000);
    state.pollTimer = setInterval(poll, 1800);
    state.clockTimer = setInterval(updateClocks, 500);
    tick();
    poll();
  }

  function stopTimers() {
    if (state.tickTimer) clearInterval(state.tickTimer);
    if (state.pollTimer) clearInterval(state.pollTimer);
    if (state.clockTimer) clearInterval(state.clockTimer);
    state.tickTimer = state.pollTimer = state.clockTimer = null;
    stopSubtitleWatchdog();
    stopSubtitleRender();
  }

  async function tick() {
    const session = state.session;
    if (!session) return;
    const position = getPosition();
    updateClocks();
    try {
      await api(`/api/session/${session.id}/sync`, {
        method: "POST",
        body: { position, playing: isPlaying(), duration: getDuration() },
      });
    } catch (err) {
      /* 心跳失败不打扰用户，下一轮会重试 */
    }
    maybeCaptureFrame(position);
  }

  async function poll() {
    const session = state.session;
    if (!session) return;
    try {
      const data = await api(`/api/session/${session.id}/events?after=${state.lastId}`);
      if (!data.ok) return;
      for (const comment of data.comments || []) {
        state.lastId = Math.max(state.lastId, comment.id);
        onComment(comment);
      }
      el.thinking.hidden = !data.pending;
      if (data.pending) setAiState("思考中", "thinking");
      else setAiState(data.playing ? "观影中" : "暂停中", "live");
      if (data.ended) onSessionEnded();
    } catch (err) {
      /* 等下一轮 */
    }
  }

  async function primeHistory() {
    const session = state.session;
    if (!session) return;
    try {
      const data = await api(`/api/session/${session.id}/events?after=0`);
      for (const comment of data.comments || []) {
        state.lastId = Math.max(state.lastId, comment.id);
        renderNote(comment);
      }
    } catch (err) {
      /* ignore */
    }
  }

  function updateClocks() {
    const seconds = getPosition();
    if (state.session && state.session.source === "external") {
      el.extClock.textContent = fmt(seconds, true);
    }
    el.remuxClock.textContent = fmt(seconds, true);
  }

  function updateExtClock() {
    el.extClock.textContent = fmt(getPosition(), true);
  }

  function maybeCaptureFrame(position) {
    if (!state.session || !state.settings.vision) return;
    if (state.session.source === "external") return;
    if (!isPlaying()) return;
    if (performance.now() - state.lastFrameAt < 20000) return;
    const base64 = captureFrame();
    if (!base64) return;
    fetch(`/api/session/${state.session.id}/frame?t=${position}`, {
      method: "POST",
      body: base64,
    }).catch(() => {});
  }

  /** 截当前一帧（不节流；手动「让 TA 看画面」专用）。返回 base64 或 false。 */
  function captureFrame() {
    if (!state.session || state.session.source === "external") return false;
    if (el.video.readyState < 2 || !el.video.videoWidth) return false;
    try {
      const width = 480;
      const height = Math.max(1, Math.round((el.video.videoHeight * width) / el.video.videoWidth));
      canvas.width = width;
      canvas.height = height;
      canvasCtx.drawImage(el.video, 0, 0, width, height);
      const dataUrl = canvas.toDataURL("image/jpeg", 0.62);
      const base64 = dataUrl.split(",")[1] || "";
      if (!base64) return false;
      state.lastFrameAt = performance.now();
      return base64;
    } catch (err) {
      return false;
    }
  }

  /** 点一下：把当前画面立刻发给 AI，让它马上说两句（不用等 20 秒的自动节奏）。 */
  async function lookAtFrame() {
    const session = state.session;
    if (!session || session.source === "external") return;
    if (!state.settings.vision) {
      toast("先在「设置」里打开「让 AI 看画面」，它才能看画面。", true);
      openSettings();
      return;
    }
    const base64 = captureFrame();
    if (!base64) {
      toast("画面还没准备好，等几秒再点一次。", true);
      return;
    }
    try {
      await api(`/api/session/${session.id}/frame?t=${getPosition()}`, {
        method: "POST",
        body: base64,
      });
      await api(`/api/session/${session.id}/look`, { method: "POST" });
      toast("已让 TA 看一眼当前画面，等它说两句。");
    } catch (err) {
      toast(`让 TA 看画面失败：${err.message}`, true);
    }
  }

  function setAiState(text, mode) {
    el.aiState.textContent = text;
    el.aiDot.className = "status-dot" + (mode ? ` ${mode}` : "");
  }

  // ------------------------------------------------------------------ 点评
  function onComment(comment) {
    renderNote(comment);
    if (comment.kind !== "user") {
      enqueueDanmaku(comment.text, comment.kind);
    }
    if (comment.kind === "user") {
      el.thinking.hidden = false;
    }
  }

  function renderNote(comment) {
    if (!el.noteList.querySelector(".note") && el.noteList.querySelector(".empty")) {
      el.noteList.innerHTML = "";
    }
    const node = document.createElement("div");
    node.className = `note ${comment.kind || ""}`;
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "note-time";
    chip.textContent = fmt(comment.t);
    chip.title = "跳到这个时间";
    chip.addEventListener("click", () => seekTo(comment.t));
    const body = document.createElement("div");
    body.className = "note-body";
    body.textContent = comment.text;
    node.appendChild(chip);
    node.appendChild(body);
    el.noteList.appendChild(node);
    el.noteCount.textContent = String(el.noteList.querySelectorAll(".note").length);
    el.noteList.scrollTop = el.noteList.scrollHeight;
  }

  function enqueueDanmaku(text, kind) {
    state.danmakuQueue.push({ text, kind });
    if (!state.danmakuTimer) nextDanmaku();
  }

  function nextDanmaku() {
    const item = state.danmakuQueue.shift();
    if (!item) {
      state.danmakuTimer = null;
      return;
    }
    if (state.danmakuTimer) clearTimeout(state.danmakuTimer);
    const node = document.createElement("div");
    node.className = `danmaku ${item.kind || ""}`;
    node.textContent = item.text;
    el.subtitleLayer.innerHTML = "";
    el.subtitleLayer.appendChild(node);
    state.currentDanmaku = node;
    requestAnimationFrame(() => node.classList.add("show"));
    state.danmakuTimer = setTimeout(() => {
      node.classList.remove("show");
      setTimeout(() => {
        if (node.parentNode) node.parentNode.removeChild(node);
        if (state.currentDanmaku === node) nextDanmaku();
      }, 420);
    }, 7200);
  }

  function onSessionEnded() {
    if (!state.session) return;
    stopTimers();
    el.btnEnd.hidden = true;
    setAiState("已结束", "");
    toast("这场就看完了，辛苦啦。");
  }

  async function endSession() {
    if (!state.session) return;
    const sessionId = state.session.id;
    state.session = null;
    stopTimers();
    resetMedia();
    try {
      await api(`/api/session/${sessionId}/end`, { method: "POST" });
    } catch (err) {
      /* ignore */
    }
    el.nowTitle.textContent = "还没有开始";
    el.nowMeta.textContent = "—";
    renderSubtitleTip([]);
    el.btnEnd.hidden = true;
    el.btnSubtitle.hidden = true;
    el.btnLook.hidden = true;
    el.externalPanel.hidden = true;
    el.screen.hidden = false;
    el.placeholder.hidden = false;
    el.placeholder.querySelector("h3").textContent = "挑一部片子，一起看";
    el.placeholder.querySelector("p").textContent =
      "AI 会跟着字幕看剧情，看到有意思的地方会小声说一句。";
    el.placeholder.querySelector(".ph-tip").textContent =
      "NAS 上的片源直接点播，也可以打开电脑里的文件";
    setAiState("空闲", "");
    state.activeMovieId = "";
    renderLibrary();
  }

  async function uploadSubtitle(file) {
    if (!state.session || !file) return;
    try {
      const buffer = await file.arrayBuffer();
      let text;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
      } catch (err) {
        text = new TextDecoder("gb18030").decode(buffer);
      }
      const result = await api(`/api/session/${state.session.id}/subtitle`, {
        method: "POST",
        body: { text, name: file.name },
      });
      if (result.ok) {
        state.session.has_sub = true;
        state.session.subtitle = file.name;
        el.nowMeta.textContent = metaLine(state.session);
        const count = await fetchCues(state.session);
        if (count) {
          el.btnSubInfo.hidden = true;
          el.btnRefetch.hidden = true;
          setSubStatus(`字幕 ${count} 条 · ${file.name}`, "ok");
          toast(`字幕已加载（${count} 条），AI 现在能看懂台词了。`);
        } else {
          toast("字幕文件解析出来了，但网页没取到时间轴，点「字幕诊断」看看。", true);
        }
      } else {
        toast("字幕解析失败，换一个 srt/ass 文件试试。", true);
      }
    } catch (err) {
      toast(`字幕加载失败：${err.message}`, true);
    }
  }

  // ------------------------------------------------------------------ 设置
  function openSettings() {
    el.intervalRange.value = String(state.settings.interval);
    el.intervalValue.textContent = `${state.settings.interval} 秒`;
    el.visionToggle.checked = Boolean(state.settings.vision);
    el.settingsModal.hidden = false;
  }

  function closeSettings() {
    el.settingsModal.hidden = true;
  }

  async function saveSettings() {
    state.settings.interval = Number(el.intervalRange.value) || 90;
    state.settings.vision = Boolean(el.visionToggle.checked);
    if (state.session) {
      try {
        const result = await api(`/api/session/${state.session.id}/settings`, {
          method: "POST",
          body: { interval: state.settings.interval, vision: state.settings.vision },
        });
        if (result.settings) state.settings = { ...state.settings, ...result.settings };
        toast("设置已更新");
      } catch (err) {
        toast(`保存失败：${err.message}`, true);
      }
    } else {
      state.defaults = { ...state.settings };
      toast("已保存，下一场观影生效");
    }
    closeSettings();
  }

  // ------------------------------------------------------------------ 绑定
  function bind() {
    el.search.addEventListener("input", renderLibrary);
    el.btnRefresh.addEventListener("click", async () => {
      el.btnRefresh.textContent = "…";
      await loadLibrary(true);
      el.btnRefresh.textContent = "⟳";
    });
    el.btnLocal.addEventListener("click", () => el.localFile.click());
    el.localFile.addEventListener("change", () => {
      const file = el.localFile.files && el.localFile.files[0];
      el.localFile.value = "";
      if (file) startLocal(file);
    });
    el.localSub.addEventListener("change", () => {
      const file = el.localSub.files && el.localSub.files[0];
      el.localSub.value = "";
      if (file) uploadSubtitle(file);
    });
    el.btnSubtitle.addEventListener("click", () => el.localSub.click());
    el.btnSubInfo.addEventListener("click", () => showSubtitleInfo(false));
    el.btnDiagCopy.addEventListener("click", copyDiagnostics);
    el.btnLook.addEventListener("click", lookAtFrame);
    el.btnRefetch.addEventListener("click", refetchSubtitle);
    el.btnExternal.addEventListener("click", startExternal);
    el.btnEnd.addEventListener("click", endSession);
    el.btnSettings.addEventListener("click", openSettings);
    el.btnCloseSettings.addEventListener("click", closeSettings);
    el.settingsModal.addEventListener("click", (event) => {
      if (event.target === el.settingsModal) closeSettings();
    });
    el.intervalRange.addEventListener("input", () => {
      el.intervalValue.textContent = `${el.intervalRange.value} 秒`;
    });
    el.btnSaveSettings.addEventListener("click", saveSettings);

    el.extStart.addEventListener("click", () => {
      beginExternalSync();
    });
    el.extPause.addEventListener("click", () => {
      if (!state.session) return;
      if (state.ext.running) {
        state.ext.base += (performance.now() - state.ext.startedAt) / 1000;
        state.ext.running = false;
      }
      updateExtClock();
    });
    el.extMinus.addEventListener("click", () => {
      state.ext.base = Math.max(0, state.ext.base - 10);
      state.ext.startedAt = performance.now();
      updateExtClock();
    });
    el.extPlus.addEventListener("click", () => {
      state.ext.base += 10;
      state.ext.startedAt = performance.now();
      updateExtClock();
    });

    el.remuxPlay.addEventListener("click", () => {
      if (el.video.paused) {
        el.video.play().catch(() => {});
        el.remuxPlay.textContent = "❚❚";
      } else {
        el.video.pause();
        el.remuxPlay.textContent = "▶";
      }
    });
    el.remuxJumpGo.addEventListener("click", () => {
      const seconds = parseClock(el.remuxJump.value);
      if (seconds === null) {
        toast("时间格式：12:34 或 01:02:03");
        return;
      }
      reloadRemux(seconds);
    });
    el.remuxJump.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        el.remuxJumpGo.click();
      }
    });
    el.remuxFull.addEventListener("click", () => {
      if (document.fullscreenElement) document.exitFullscreen();
      else if (el.screen.requestFullscreen) el.screen.requestFullscreen();
    });

    el.video.addEventListener("play", () => {
      el.remuxPlay.textContent = "❚❚";
    });
    el.video.addEventListener("pause", () => {
      el.remuxPlay.textContent = "▶";
    });
    el.video.addEventListener("error", () => {
      if (!state.session) return;
      toast("视频加载失败：可能是容器/编码不被浏览器支持，试试开启 ffmpeg 转封装或换个片源。", true, 8000);
    });

    el.chatForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      const session = state.session;
      if (!session) {
        toast("先挑一部片子吧");
        return;
      }
      const text = (el.chatInput.value || "").trim();
      if (!text) return;
      el.chatInput.value = "";
      try {
        await api(`/api/session/${session.id}/chat`, { method: "POST", body: { text } });
      } catch (err) {
        toast(`发送失败：${err.message}`, true);
      }
    });

    document.addEventListener("keydown", (event) => {
      const tag = (event.target && event.target.tagName) || "";
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      if (!state.session) return;
      if (event.code === "Space") {
        event.preventDefault();
        if (state.session.source === "external") {
          state.ext.running ? el.extPause.click() : el.extStart.click();
        } else if (el.video.paused) {
          el.video.play().catch(() => {});
        } else {
          el.video.pause();
        }
      } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        const delta = event.key === "ArrowLeft" ? -10 : 10;
        seekTo(getPosition() + delta);
      }
    });
  }

  // ------------------------------------------------------------------ 启动
  async function init() {
    bind();
    try {
      state.meta = await api("/api/meta");
      if (state.meta) {
        state.defaults = {
          interval: Number(state.meta.defaults?.interval || 90),
          vision: Boolean(state.meta.defaults?.vision ?? true),
        };
        state.settings = { ...state.defaults };
        const botName = state.meta.bot_name || "AI";
        el.brandSub.textContent = `和 ${botName} 边看边聊`;
      }
    } catch (err) {
      /* 元信息拿不到也能用 */
    }
    await loadLibrary();

    const sessionId = new URLSearchParams(location.search).get("s");
    if (sessionId) await resumeSession(sessionId);
  }

  init();
})();