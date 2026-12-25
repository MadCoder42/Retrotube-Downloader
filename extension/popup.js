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
  refreshBtn: $("#refreshBtn"),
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

  // Playlist elements
  playlistInfo: $("#playlistInfo"),
  playlistTitle: $("#playlistTitle"),
  playlistMeta: $("#playlistMeta"),
  playlistEntryList: $("#playlistEntryList"),
  playlistNone: $("#playlistNone"),
  cooldownInput: $("#cooldownInput"),
  playlistDownloadType: $("#playlistDownloadType"),
  playlistVideoQuality: $("#playlistVideoQuality"),
  playlistAudioFormat: $("#playlistAudioFormat"),
  playlistAudioQuality: $("#playlistAudioQuality"),
  playlistVideoOpts: $("#playlistVideoOpts"),
  playlistAudioOpts: $("#playlistAudioOpts"),
  playlistSubsOpts: $("#playlistSubsOpts"),
  playlistSubLang: $("#playlistSubLang"),
  playlistSubFormat: $("#playlistSubFormat"),
  downloadPlaylistBtn: $("#downloadPlaylistBtn"),
  stopPlaylistBtn: $("#stopPlaylistBtn"),
  playlistProgressLabel: $("#playlistProgressLabel"),
  playlistProgressText: $("#playlistProgressText"),
};

let currentUrl = null;
let currentCacheKey = null;
let currentTabId = null;
let lastInfo = null;
let jobInFlight = false;
let currentJobId = null;
let probingInfo = false;
let probingPlaylist = false;

const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
]);

function normalizeCacheUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  try {
    const u = new URL(rawUrl);
    u.hash = "";
    if (YOUTUBE_HOSTS.has(u.hostname.toLowerCase())) {
      u.searchParams.delete("t");
    }
    return u.toString();
  } catch (e) {
    return rawUrl;
  }
}

function isProbing() {
  return probingInfo || probingPlaylist;
}

function updateRefreshButton() {
  const isHttp = !!(currentUrl && /^https?:\/\//i.test(currentUrl));
  const probing = isProbing();
  const busy = probing || jobInFlight || playlistState.running;
  els.refreshBtn.disabled = !isHttp || busy;
  els.refreshBtn.classList.toggle("spinning", probing);
  if (probing) {
    els.refreshBtn.title = "Refreshing page info…";
  } else if (jobInFlight || playlistState.running) {
    els.refreshBtn.title = "Unavailable while a download is running";
  } else {
    els.refreshBtn.title = "Refresh page info";
  }
}

function resetProbeDisplay() {
  lastInfo = null;
  els.thumb.classList.add("hidden");
  els.thumb.removeAttribute("src");
  els.thumbPlaceholder.classList.remove("hidden");
  els.videoTitle.textContent = "Probing current tab with yt-dlp…";
  els.videoMeta.textContent = "—";

  els.videoQuality.innerHTML = '<option value="">Probing video…</option>';
  els.subLang.innerHTML = '<option value="">Probing video…</option>';
  els.playlistVideoQuality.innerHTML = '<option value="">Probe a single video first…</option>';
  els.playlistSubLang.innerHTML = '<option value="">Probe a single video first…</option>';

  playlistState.detected = false;
  playlistState.info = null;
  playlistState.entries = [];
  els.playlistInfo.classList.add("hidden");
  els.playlistEntryList.classList.add("hidden");
  els.playlistEntryList.innerHTML = "";
  els.playlistNone.classList.remove("hidden");
  els.playlistNone.innerHTML = "Probing playlist…";

  setJobInFlight(jobInFlight);
}

let playlistState = {
  detected: false,
  info: null,          // {title, video_count, uploader}
  entries: [],          // [{title, url, duration_string, id}]
  running: false,
  currentIndex: -1,
  completedCount: 0,
};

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

/* ------------------------------------------------------------------ */
/* Playlist helpers                                                    */
/* ------------------------------------------------------------------ */

function switchToTab(tabName) {
  els.tabs.forEach((b) => {
    const match = b.dataset.tab === tabName;
    b.classList.toggle("active", match);
    b.setAttribute("aria-selected", String(match));
  });
  els.panels.forEach((p) => p.classList.toggle("hidden", p.dataset.panel !== tabName));
}

function renderPlaylistInfo(info) {
  if (!info) return;
  playlistState.info = info;
  els.playlistInfo.classList.remove("hidden");
  els.playlistNone.classList.add("hidden");
  els.playlistTitle.textContent = info.title || "Untitled Playlist";
  const bits = [];
  if (info.video_count || info.entry_count) {
    bits.push(`${info.video_count || info.entry_count} videos`);
  }
  if (info.uploader) bits.push(info.uploader);
  els.playlistMeta.textContent = bits.join(" · ") || "—";
}

function renderPlaylistEntries(entries) {
  playlistState.entries = entries;
  playlistState.detected = true;
  els.playlistEntryList.innerHTML = "";
  els.playlistEntryList.classList.remove("hidden");
  els.playlistNone.classList.add("hidden");

  if (!entries || entries.length === 0) {
    els.playlistNone.classList.remove("hidden");
    els.playlistNone.innerHTML = "No videos found<br>in this playlist";
    els.downloadPlaylistBtn.disabled = true;
    return;
  }

  entries.forEach((entry, i) => {
    const div = document.createElement("div");
    div.className = "playlist-entry";
    div.dataset.index = i;

    const idxSpan = document.createElement("span");
    idxSpan.className = "entry-index";
    idxSpan.textContent = String(i + 1).padStart(2, "0");

    const titleSpan = document.createElement("span");
    titleSpan.className = "entry-title";
    titleSpan.textContent = entry.title || `Video ${i + 1}`;
    titleSpan.title = entry.title || "";

    const durSpan = document.createElement("span");
    durSpan.className = "entry-duration";
    durSpan.textContent = entry.duration_string || "";

    div.appendChild(idxSpan);
    div.appendChild(titleSpan);
    div.appendChild(durSpan);
    els.playlistEntryList.appendChild(div);
  });

  els.downloadPlaylistBtn.disabled = playlistState.running;
}

function updatePlaylistEntryStates(currentIndex, completedCount) {
  const items = els.playlistEntryList.querySelectorAll(".playlist-entry");
  items.forEach((item) => {
    const idx = Number(item.dataset.index);
    item.classList.remove("entry-done", "entry-current");
    if (idx < completedCount) {
      item.classList.add("entry-done");
    } else if (idx === currentIndex) {
      item.classList.add("entry-current");
      item.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  });
}

function showPlaylistProgress(data) {
  const { currentIndex, completedCount, totalCount, status } = data;

  playlistState.running = (status !== "finished" && status !== "stopped");
  playlistState.currentIndex = currentIndex;
  playlistState.completedCount = completedCount;

  els.playlistProgressLabel.classList.remove("hidden");
  els.playlistProgressText.textContent =
    `PLAYLIST: ${completedCount}/${totalCount} done`;

  updatePlaylistEntryStates(currentIndex, completedCount);

  els.downloadPlaylistBtn.classList.add("hidden");
  els.stopPlaylistBtn.classList.remove("hidden");
  els.stopPlaylistBtn.disabled = false;
}

function hidePlaylistProgress() {
  els.playlistProgressLabel.classList.add("hidden");
  els.downloadPlaylistBtn.classList.remove("hidden");
  els.stopPlaylistBtn.classList.add("hidden");

  const items = els.playlistEntryList.querySelectorAll(".playlist-entry");
  items.forEach((item) => item.classList.remove("entry-done", "entry-current"));
}

/* ------------------------------------------------------------------ */
/* Video info / quality population                                     */
/* ------------------------------------------------------------------ */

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

  // --- video qualities (main video tab) ---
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

  // --- playlist video quality (mirrors main tab) ---
  els.playlistVideoQuality.innerHTML = "";
  if (heights.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "No video streams found";
    els.playlistVideoQuality.appendChild(opt);
  } else {
    for (const h of heights) {
      const opt = document.createElement("option");
      opt.value = String(h);
      opt.textContent = `${h}p${h >= 2160 ? " (4K)" : h >= 1440 ? " (2K)" : ""}`;
      els.playlistVideoQuality.appendChild(opt);
    }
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

  // playlist subtitle languages (mirrors the single-video probe;
  // entries themselves are flat-probed and carry no per-item sub list, so
  // we reuse the language list from the current tab's single video)
  els.playlistSubLang.innerHTML = "";
  if (subs.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "No subtitles available";
    els.playlistSubLang.appendChild(opt);
  } else {
    for (const s of subs) {
      const opt = document.createElement("option");
      // Carry both the bare code and auto flag so the background can
      // resolve "auto if no manual" against each entry.
      opt.value = JSON.stringify({ lang: s.lang, auto: s.auto });
      opt.textContent = `${s.name}${s.auto ? " (auto)" : ""}`;
      els.playlistSubLang.appendChild(opt);
    }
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

  // Playlist buttons
  const canPlaylistDownload = playlistState.detected && playlistState.entries.length > 0;
  els.downloadPlaylistBtn.disabled = inFlight || !canPlaylistDownload;
  if (!inFlight) currentJobId = null;
  updateRefreshButton();
}

function formatEta(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "";
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}h ${String(m).padStart(2, "0")}m ${String(s).padStart(2, "0")}s`;
  }
  if (m > 0) {
    return `${m}m ${String(s).padStart(2, "0")}s`;
  }
  return `${s}s`;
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
  const etaText = !stopping ? formatEta(p.eta) : "";
  els.progressEta.textContent = etaText ? `ETA ${etaText}` : "";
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
      if (!msg.data.connected) {
        probingInfo = false;
        probingPlaylist = false;
        updateRefreshButton();
      }
      if (msg.data.error) appendLog(`ERROR: ${msg.data.error}`);
      break;
    case "info":
      if (msg.data._cacheKey && currentCacheKey && msg.data._cacheKey !== currentCacheKey) {
        break;
      }
      probingInfo = false;
      renderInfo(msg.data);
      setJobInFlight(jobInFlight);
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
      if (msg.data._probeKind) {
        if (!msg.data._cacheKey || msg.data._cacheKey === currentCacheKey) {
          if (msg.data._probeKind === "info") {
            probingInfo = false;
            if (!lastInfo) {
              els.videoTitle.textContent = "Could not probe this page";
              els.videoMeta.textContent = "Click refresh (↻) to try again";
            }
          } else if (msg.data._probeKind === "playlist") {
            probingPlaylist = false;
            if (!playlistState.detected) {
              els.playlistNone.classList.remove("hidden");
              els.playlistNone.innerHTML = "Could not probe playlist<br>(click ↻ to retry)";
            }
          }
          updateRefreshButton();
        }
        appendLog(`ERROR: ${msg.data.message}`);
        break;
      }
      setJobInFlight(false);
      hideProgress();
      appendLog(`ERROR: ${msg.data.message}`);
      break;

    case "playlist_info":
      if (msg.data._cacheKey && currentCacheKey && msg.data._cacheKey !== currentCacheKey) {
        break;
      }
      probingPlaylist = false;
      if (msg.data.is_playlist === false) {
        // URL wasn't a playlist — fall back to normal single-video view
        playlistState.detected = false;
        els.playlistInfo.classList.add("hidden");
        els.playlistEntryList.classList.add("hidden");
        els.playlistNone.classList.remove("hidden");
        els.playlistNone.innerHTML = "This URL is not a playlist";
        els.downloadPlaylistBtn.disabled = true;
      } else {
        renderPlaylistInfo(msg.data);
        renderPlaylistEntries(msg.data.entries || []);
        // yt-dlp confirmed this URL is a playlist — show the playlist view.
        switchToTab("playlist");
      }
      updateRefreshButton();
      break;

    case "playlist_progress":
      showPlaylistProgress(msg.data);
      setJobInFlight(true);
      break;

    case "playlist_finished":
      hidePlaylistProgress();
      playlistState.running = false;
      setJobInFlight(false);
      if (msg.data.status === "finished") {
        appendLog(`✔ Playlist complete: ${msg.data.completedCount}/${msg.data.totalCount} videos`);
      } else if (msg.data.status === "stopped") {
        appendLog(`⏹ Playlist stopped: ${msg.data.completedCount}/${msg.data.totalCount} videos`);
      }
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
  if (playlistState.running) {
    // In playlist mode, stop the entire queue
    chrome.runtime.sendMessage({ cmd: "stop_playlist" });
    return;
  }
  if (!currentJobId) return;
  chrome.runtime.sendMessage({ cmd: "cancel_job", id: uid(), jobId: currentJobId });
});

els.stopPlaylistBtn.addEventListener("click", () => {
  if (!playlistState.running) return;
  chrome.runtime.sendMessage({ cmd: "stop_playlist" });
});

els.downloadPlaylistBtn.addEventListener("click", () => {
  if (!playlistState.detected || playlistState.running || !playlistState.entries.length) return;

  const downloadType = els.playlistDownloadType.value;
  const cooldownSeconds = Math.max(0, parseInt(els.cooldownInput.value, 10) || 5);

  let downloadOpts = {};
  if (downloadType === "video") {
    const height = Number(els.playlistVideoQuality.value);
    const label = els.playlistVideoQuality.selectedOptions[0]?.textContent || `${height}p`;
    if (!height) {
      appendLog("ERROR: Select a quality before downloading");
      return;
    }
    downloadOpts = { height, height_label: label };
  } else if (downloadType === "audio") {
    downloadOpts = {
      format: els.playlistAudioFormat.value,
      quality: els.playlistAudioQuality.value,
    };
  } else if (downloadType === "subtitles") {
    // A playlist probe is flat (no per-entry subtitle list), so the
    // language list comes from the single-video probe of the current
    // tab. The selected option carries its own manual/auto flag, which
    // we forward to the background host for each entry in the queue.
    let parsedSub = { lang: "en", auto: false };
    try { parsedSub = JSON.parse(els.playlistSubLang.value); } catch (e) {}
    if (!parsedSub.lang) {
      appendLog("ERROR: Select a subtitle language before downloading");
      return;
    }
    downloadOpts = {
      sub_lang: parsedSub.lang,
      sub_format: els.playlistSubFormat.value,
      sub_auto: !!parsedSub.auto,
    };
  }

  playlistState.running = true;
  els.downloadPlaylistBtn.classList.add("hidden");
  els.stopPlaylistBtn.classList.remove("hidden");
  els.stopPlaylistBtn.disabled = false;

  setJobInFlight(true);
  appendLog(`Starting playlist download: ${playlistState.entries.length} videos, ${cooldownSeconds}s cooldown`);

  chrome.runtime.sendMessage({
    cmd: "start_playlist",
    url: currentUrl,
    downloadType,
    downloadOpts,
    cooldownSeconds,
  });
});

els.refreshBtn.addEventListener("click", async () => {
  if (!currentUrl || !/^https?:\/\//i.test(currentUrl)) return;
  if (isProbing() || jobInFlight || playlistState.running) return;

  probingInfo = true;
  probingPlaylist = true;
  resetProbeDisplay();
  updateRefreshButton();

  const res = await chrome.runtime.sendMessage({
    cmd: "refresh_page",
    url: currentUrl,
  });
  if (!res || !res.ok) {
    probingInfo = false;
    probingPlaylist = false;
    updateRefreshButton();
  }
});

// Toggle video/audio/subtitle options in playlist panel
els.playlistDownloadType.addEventListener("change", () => {
  const val = els.playlistDownloadType.value;
  els.playlistVideoOpts.classList.toggle("hidden", val !== "video");
  els.playlistAudioOpts.classList.toggle("hidden", val !== "audio");
  els.playlistSubsOpts.classList.toggle("hidden", val !== "subtitles");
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
  currentCacheKey = normalizeCacheUrl(currentUrl);

  const state = await chrome.runtime.sendMessage({ cmd: "get_state", url: currentUrl });
  const cachedPage = state?.cachedPage || null;
  const probing = state?.probing || { info: false, playlist: false };

  if (state) {
    setConnected(!!state.connected);
    if (Array.isArray(state.log)) renderLog(state.log);

    // Restore running playlist queue if active on this page
    const runningOnThisPage = !!(
      state.playlist &&
      state.playlist.status === "running" &&
      normalizeCacheUrl(state.playlist.url) === currentCacheKey &&
      state.playlist.entries.length > 0
    );
    if (runningOnThisPage) {
      renderPlaylistInfo(state.playlist.info);
      renderPlaylistEntries(state.playlist.entries);
      showPlaylistProgress({
        currentIndex: state.playlist.currentIndex,
        completedCount: state.playlist.completedCount,
        totalCount: state.playlist.entries.length,
        status: "running",
      });
      setJobInFlight(true);
      switchToTab("playlist");
    } else if (cachedPage && cachedPage.playlist) {
      if (cachedPage.playlist.is_playlist) {
        renderPlaylistInfo(cachedPage.playlist.info);
        renderPlaylistEntries(cachedPage.playlist.entries || []);
        switchToTab("playlist");
      } else {
        playlistState.detected = false;
        els.playlistNone.classList.remove("hidden");
        els.playlistNone.innerHTML = "This URL is not a playlist";
        els.downloadPlaylistBtn.disabled = true;
      }
    }

    if (cachedPage && cachedPage.info) {
      renderInfo(cachedPage.info);
    }

    if (state.currentJobId && state.progress) {
      currentJobId = state.currentJobId;
      setJobInFlight(true);
      renderProgress(state.progress);
    } else if (state.currentJobId) {
      currentJobId = state.currentJobId;
      setJobInFlight(true);
    }
  }

  if (!currentUrl || !/^https?:\/\//i.test(currentUrl)) {
    els.videoTitle.textContent = "Open a video page first";
    els.videoMeta.textContent = "This tab has no http(s) URL to probe";
    updateRefreshButton();
    return;
  }

  const hasCachedInfo = !!(cachedPage && cachedPage.info);
  const hasCachedPlaylist = !!(cachedPage && cachedPage.playlist);

  if (!hasCachedInfo) {
    probingInfo = true;
    els.videoTitle.textContent = "Probing current tab with yt-dlp…";
    if (!probing.info) {
      send("probe", { url: currentUrl });
    }
  }

  if (!hasCachedPlaylist && !(state?.playlist?.status === "running" && normalizeCacheUrl(state.playlist.url) === currentCacheKey)) {
    probingPlaylist = true;
    if (!probing.playlist) {
      send("probe_playlist", { url: currentUrl });
    }
  }

  updateRefreshButton();
}

boot();