/**
 * popup.js
 * ---------------------------------------------------------------------
 * Drives the popup UI. Talks only to background.js (never directly to
 * the native host) via chrome.runtime.sendMessage / onMessage, so the
 * download keeps running even if the popup is closed mid-transfer.
 * ---------------------------------------------------------------------
 */

const $ = (sel) => document.querySelector(sel);

const els = {
  crtFrame: $("#crtFrame"),
  connLed: $("#connLed"),
  themeToggle: $("#themeToggle"),
  thumb: $("#thumb"),
  thumbPlaceholder: $("#thumbPlaceholder"),
  videoTitle: $("#videoTitle"),
  videoMeta: $("#videoMeta"),
  tabs: document.querySelectorAll(".tab-btn"),
  panels: document.querySelectorAll(".panel"),
  videoQuality: $("#videoQuality"),
  downloadVideoBtn: $("#downloadVideoBtn"),
  audioFormat: $("#audioFormat"),
  audioQuality: $("#audioQuality"),
  downloadAudioBtn: $("#downloadAudioBtn"),
  subLang: $("#subLang"),
  subFormat: $("#subFormat"),
  downloadSubBtn: $("#downloadSubBtn"),
  progressSection: $("#progressSection"),
  progressStage: $("#progressStage"),
  progressPct: $("#progressPct"),
  segmentFill: $("#segmentFill"),
  progressSpeed: $("#progressSpeed"),
  progressEta: $("#progressEta"),
  stopBtn: $("#stopBtn"),
  consoleLog: $("#consoleLog"),
  helpBtn: $("#helpBtn"),
};

let currentUrl = null;
let currentTabId = null;
let lastInfo = null;
let jobInFlight = false;
let currentJobId = null;

/* ------------------------------------------------------------------ */
/* Theme                                                                */
/* ------------------------------------------------------------------ */
async function initTheme() {
  const { retrotubeTheme } = await chrome.storage.local.get("retrotubeTheme");
  let isLight;
  if (retrotubeTheme === "light" || retrotubeTheme === "dark") {
    isLight = retrotubeTheme === "light";
  } else {
    isLight = !window.matchMedia("(prefers-color-scheme: dark)").matches;
  }
  applyTheme(isLight);
}

function applyTheme(isLight) {
  document.body.classList.toggle("light-theme", isLight);
  els.themeToggle.setAttribute("aria-pressed", String(isLight));
}

els.themeToggle.addEventListener("click", async () => {
  const isLight = !document.body.classList.contains("light-theme");
  applyTheme(isLight);
  await chrome.storage.local.set({ retrotubeTheme: isLight ? "light" : "dark" });
});

/* ------------------------------------------------------------------ */
/* Console log                                                         */
/* ------------------------------------------------------------------ */
function renderLog(lines) {
  els.consoleLog.innerHTML = "";
  for (const line of lines.slice(-60)) {
    const div = document.createElement("div");
    if (/error/i.test(line)) div.className = "err";
    div.textContent = line;
    els.consoleLog.appendChild(div);
  }
  els.consoleLog.scrollTop = els.consoleLog.scrollHeight;
}

function appendLog(line) {
  const div = document.createElement("div");
  if (/error/i.test(line)) div.className = "err";
  div.textContent = `[${new Date().toLocaleTimeString()}] ${line}`;
  els.consoleLog.appendChild(div);
  els.consoleLog.scrollTop = els.consoleLog.scrollHeight;
}

/* ------------------------------------------------------------------ */
/* Tabs                                                                 */
/* ------------------------------------------------------------------ */
els.tabs.forEach((btn) => {
  btn.addEventListener("click", () => {
    els.tabs.forEach((b) => {
      b.classList.toggle("active", b === btn);
      b.setAttribute("aria-selected", String(b === btn));
    });
    const target = btn.dataset.tab;
    els.panels.forEach((p) => p.classList.toggle("hidden", p.dataset.panel !== target));
  });
});

/* ------------------------------------------------------------------ */
/* Connection status                                                   */
/* ------------------------------------------------------------------ */
function setConnected(connected) {
  els.connLed.classList.toggle("led-on", connected);
  els.connLed.classList.toggle("led-off", !connected);
  els.connLed.title = connected
    ? "Bridge status: connected"
    : "Bridge status: not connected — click 'Setup help' below";
}

/* ------------------------------------------------------------------ */
/* Video info / quality population                                     */
/* ------------------------------------------------------------------ */
function humanSize(bytes) {
  if (!bytes) return "";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(1)}${units[i]}`;
}

function renderInfo(info) {
  lastInfo = info;

  els.videoTitle.textContent = info.title || currentUrl;
  const bits = [];
  if (info.duration_string) bits.push(info.duration_string);
  if (info.extractor) bits.push(info.extractor);
  els.videoMeta.textContent = bits.join(" · ") || "—";

  if (info.thumbnail) {
    els.thumb.src = info.thumbnail;
    els.thumb.classList.remove("hidden");
    els.thumbPlaceholder.classList.add("hidden");
  } else {
    els.thumb.classList.add("hidden");
    els.thumbPlaceholder.classList.remove("hidden");
  }

  // --- video qualities ---
  els.videoQuality.innerHTML = "";
  const heights = (info.video_heights || []).slice().sort((a, b) => b - a);
  if (heights.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "No video streams found";
    els.videoQuality.appendChild(opt);
    els.downloadVideoBtn.disabled = true;
  } else {
    for (const h of heights) {
      const opt = document.createElement("option");
      opt.value = String(h);
      opt.textContent = `${h}p${h >= 2160 ? " (4K)" : h >= 1440 ? " (2K)" : ""}`;
      els.videoQuality.appendChild(opt);
    }
    els.downloadVideoBtn.disabled = false;
  }

  // --- subtitle languages ---
  els.subLang.innerHTML = "";
  const subs = info.subtitles || [];
  if (subs.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "No subtitles available";
    els.subLang.appendChild(opt);
    els.downloadSubBtn.disabled = true;
  } else {
    for (const s of subs) {
      const opt = document.createElement("option");
      opt.value = JSON.stringify({ lang: s.lang, auto: s.auto });
      opt.textContent = `${s.name}${s.auto ? " (auto-generated)" : ""}`;
      els.subLang.appendChild(opt);
    }
    els.downloadSubBtn.disabled = false;
  }

  els.downloadAudioBtn.disabled = false;
}

/* ------------------------------------------------------------------ */
/* Progress                                                             */
/* ------------------------------------------------------------------ */
function setJobInFlight(inFlight) {
  jobInFlight = inFlight;
  els.downloadVideoBtn.disabled = inFlight || !lastInfo || (lastInfo.video_heights || []).length === 0;
  els.downloadAudioBtn.disabled = inFlight || !lastInfo;
  els.downloadSubBtn.disabled = inFlight || !lastInfo || (lastInfo.subtitles || []).length === 0;
  els.stopBtn.disabled = !inFlight;
  if (!inFlight) currentJobId = null;
}

function renderProgress(p) {
  els.progressSection.classList.remove("hidden");
  const stopping = p.stage === "stopping";
  const pct = typeof p.percent === "number" ? Math.max(0, Math.min(100, p.percent)) : null;
  els.progressStage.textContent = stopping ? "STOPPING…" : (p.stage || p.status || "working").toUpperCase();
  if (pct != null) {
    els.progressPct.textContent = `${pct.toFixed(1)}%`;
    els.segmentFill.style.width = `${pct}%`;
  }
  els.progressSpeed.textContent = !stopping && p.speed ? `SPD ${p.speed}` : "";
  els.progressEta.textContent = !stopping && p.eta != null ? `ETA ${p.eta}s` : "";
}

function hideProgress() {
  els.progressSection.classList.add("hidden");
}

/* ------------------------------------------------------------------ */
/* Messaging with background.js                                        */
/* ------------------------------------------------------------------ */
function uid() {
  return (crypto.randomUUID && crypto.randomUUID()) || String(Date.now() + Math.random());
}

function send(cmd, extra = {}) {
  return chrome.runtime.sendMessage({ cmd, id: uid(), ...extra });
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || !msg.event) return;

  switch (msg.event) {
    case "connection":
      setConnected(!!msg.data.connected);
      if (msg.data.error) appendLog(`ERROR: ${msg.data.error}`);
      break;
    case "info":
      renderInfo(msg.data);
      setJobInFlight(false);
      break;
    case "progress":
      setJobInFlight(true);
      renderProgress(msg.data);
      break;
    case "finished":
      setJobInFlight(false);
      hideProgress();
      appendLog(`✔ Saved: ${msg.data.filepath || "done"}`);
      break;
    case "cancelled":
      setJobInFlight(false);
      hideProgress();
      appendLog(`⏹ ${msg.data.message || "Download cancelled and removed."}`);
      break;
    case "error":
      setJobInFlight(false);
      hideProgress();
      appendLog(`ERROR: ${msg.data.message}`);
      break;
  }
});

/* ------------------------------------------------------------------ */
/* Download actions                                                    */
/* ------------------------------------------------------------------ */
els.downloadVideoBtn.addEventListener("click", () => {
  if (!currentUrl || jobInFlight) return;
  const height = Number(els.videoQuality.value);
  const label = els.videoQuality.selectedOptions[0]?.textContent || `${height}p`;
  currentJobId = uid();
  setJobInFlight(true);
  chrome.runtime.sendMessage({
    cmd: "download_video", id: currentJobId,
    url: currentUrl, height, heightLabel: label,
  });
});

els.downloadAudioBtn.addEventListener("click", () => {
  if (!currentUrl || jobInFlight) return;
  currentJobId = uid();
  setJobInFlight(true);
  chrome.runtime.sendMessage({
    cmd: "download_audio", id: currentJobId,
    url: currentUrl, format: els.audioFormat.value, quality: els.audioQuality.value,
  });
});

els.downloadSubBtn.addEventListener("click", () => {
  if (!currentUrl || jobInFlight) return;
  let parsed = { lang: "en", auto: false };
  try { parsed = JSON.parse(els.subLang.value); } catch (e) {}
  currentJobId = uid();
  setJobInFlight(true);
  chrome.runtime.sendMessage({
    cmd: "download_subtitle", id: currentJobId,
    url: currentUrl, lang: parsed.lang, auto: parsed.auto, subFormat: els.subFormat.value,
  });
});

els.stopBtn.addEventListener("click", () => {
  if (!currentJobId) return;
  chrome.runtime.sendMessage({ cmd: "cancel_job", id: uid(), jobId: currentJobId });
});

els.helpBtn.addEventListener("click", () => {
  chrome.tabs.create({ url: chrome.runtime.getURL("help.html") });
});

/* ------------------------------------------------------------------ */
/* Boot                                                                 */
/* ------------------------------------------------------------------ */
async function boot() {
  await initTheme();

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTabId = tab?.id ?? null;
  currentUrl = tab?.url ?? null;

  const state = await chrome.runtime.sendMessage({ cmd: "get_state" });
  if (state) {
    setConnected(!!state.connected);
    if (Array.isArray(state.log)) renderLog(state.log);
    if (state.info && state.currentUrl === currentUrl) {
      renderInfo(state.info);
    }
    if (state.currentJobId && state.progress) {
      currentJobId = state.currentJobId;
      setJobInFlight(true);
      renderProgress(state.progress);
    }
  }

  if (!currentUrl || !/^https?:\/\//i.test(currentUrl)) {
    els.videoTitle.textContent = "Open a video page first";
    els.videoMeta.textContent = "This tab has no http(s) URL to probe";
    return;
  }

  if (!state || !state.info || state.currentUrl !== currentUrl) {
    els.videoTitle.textContent = "Probing current tab with yt-dlp…";
    await send("probe", { url: currentUrl });
  }
}

boot();
