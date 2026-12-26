/**
 * background.js
 * ---------------------------------------------------------------------
 * Service worker for RetroTube Downloader.
 *
 * Responsibilities:
 *   1. Maintain the Native Messaging port to native-host/retrotube_host.py.
 *   2. Load and live-sync user settings from chrome.storage.local.
 *   3. Sniff media & subtitle network streams per (tabId, frameId) via
 *      chrome.webRequest, capturing Referer/Origin/User-Agent headers.
 *   4. Manage concurrent multi-job downloads (state.activeJobs) alongside
 *      backward-compatible popup single-job and playlist queue tracking.
 *   5. Handle popup & on-page content script commands (probe, probe_media
 *      with automatic fallback URLs, start_media_download, cancel_media_job,
 *      get_frame_media, exclude_domain, open_options).
 *
 * No media bytes ever pass through this file — only small JSON control
 * messages are exchanged with the local native bridge.
 * ---------------------------------------------------------------------
 */

importScripts("settings.js");

const RTSettings = globalThis.RetroTubeSettings;

const HOST_NAME = "com.retrotube.downloader";
const KEEP_ALIVE_ALARM = "retrotube-keepalive";
const PLAYLIST_COOLDOWN_ALARM = "retrotube-playlist-cooldown";
const SETTINGS_STORAGE_KEY = "retrotubeSettings";

const MAX_CACHE_ENTRIES = 30;
const MAX_SNIFFED_PER_FRAME = 40;
const MIN_MEDIA_BYTES = 30 * 1024; // Ignore tiny <30KB video/audio responses
const MAX_PENDING_HEADERS = 500;
const PENDING_HEADER_TTL_MS = 60 * 1000;
const MEDIA_PROBE_TIMEOUT_MS = 20 * 1000;

const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
]);

const STREAM_KIND_PRIORITY = {
  hls: 0,
  dash: 1,
  video: 2,
  audio: 3,
  subtitle: 4,
};

/* ------------------------------------------------------------------ */
/* Settings (loaded & live-synced via chrome.storage.local)            */
/* ------------------------------------------------------------------ */

let currentSettings = RTSettings.normalizeSettings();

async function loadSettings() {
  try {
    const saved = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
    currentSettings = RTSettings.normalizeSettings(saved && saved[SETTINGS_STORAGE_KEY]);
  } catch (_err) {
    currentSettings = RTSettings.normalizeSettings();
  }
}

const settingsReady = loadSettings();

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes[SETTINGS_STORAGE_KEY]) {
    currentSettings = RTSettings.normalizeSettings(changes[SETTINGS_STORAGE_KEY].newValue);
  }
});

/* ------------------------------------------------------------------ */
/* Utilities                                                           */
/* ------------------------------------------------------------------ */

function uid() {
  return (crypto.randomUUID && crypto.randomUUID()) || String(Date.now() + Math.random());
}

function normalizeCacheUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  try {
    const u = new URL(rawUrl);
    u.hash = "";
    if (YOUTUBE_HOSTS.has(u.hostname.toLowerCase())) {
      u.searchParams.delete("t");
    }
    return u.toString();
  } catch (_err) {
    return rawUrl;
  }
}

function sanitizeHttpHeaders(headers) {
  if (!headers || typeof headers !== "object") return {};
  const clean = {};
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v !== "string" || !v.trim()) continue;
    const lower = k.toLowerCase();
    if (lower === "referer") clean.Referer = v.trim();
    else if (lower === "origin") clean.Origin = v.trim();
    else if (lower === "user-agent") clean["User-Agent"] = v.trim();
  }
  return clean;
}

function extractResponseHeader(headers, name) {
  if (!Array.isArray(headers)) return "";
  const target = name.toLowerCase();
  for (let i = 0; i < headers.length; i++) {
    const h = headers[i];
    if (h && typeof h.name === "string" && h.name.toLowerCase() === target) {
      return typeof h.value === "string" ? h.value : "";
    }
  }
  return "";
}

function parseResponseTotalSize(responseHeaders) {
  // Prefer total size from Content-Range (e.g. "bytes 0-1023/5242880") for 206 responses
  const contentRange = extractResponseHeader(responseHeaders, "content-range");
  if (contentRange) {
    const m = contentRange.match(/\/(\d+)\s*$/);
    if (m) {
      const total = Number(m[1]);
      if (Number.isFinite(total) && total >= 0) return total;
    }
  }
  const contentLength = extractResponseHeader(responseHeaders, "content-length");
  if (contentLength) {
    const len = Number(contentLength);
    if (Number.isFinite(len) && len >= 0) return len;
  }
  return null;
}

function isMasterManifestUrl(url, kind) {
  if (kind === "dash") return true;
  if (kind !== "hls") return false;
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    return /(?:master|index|playlist|manifest)[^/]*\.m3u8$/i.test(pathname);
  } catch (_err) {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Keep-Alive Alarm                                                    */
/* ------------------------------------------------------------------ */

function hasRunningWork() {
  const activeCount = state.activeJobs ? Object.keys(state.activeJobs).length : 0;
  return activeCount > 0 || !!state.currentJobId || state.playlist.status === "running";
}

function startKeepAlive() {
  chrome.alarms.create(KEEP_ALIVE_ALARM, { periodInMinutes: 0.4 });
}

function stopKeepAlive() {
  chrome.alarms.clear(KEEP_ALIVE_ALARM);
}

function updateKeepAlive() {
  if (hasRunningWork()) {
    startKeepAlive();
  } else {
    stopKeepAlive();
  }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === PLAYLIST_COOLDOWN_ALARM) {
    advancePlaylistQueue();
    return;
  }
  if (alarm.name !== KEEP_ALIVE_ALARM) return;
  if (!hasRunningWork()) {
    stopKeepAlive();
    return;
  }
  // Touching the port doubles as a liveness probe and resets Chrome's idle timer.
  sendToNative({ action: "ping", id: uid() });
});

/* ------------------------------------------------------------------ */
/* Optional Cookie Resolution (opt-in via settings.sendCookies)        */
/* ------------------------------------------------------------------ */

async function resolveCookiesForUrl(url, refererUrl) {
  if (!currentSettings.sendCookies) return undefined;
  if (!chrome.cookies || typeof chrome.cookies.getAll !== "function") return undefined;

  const urlsToQuery = [];
  if (typeof url === "string" && /^https?:\/\//i.test(url)) {
    urlsToQuery.push(url);
  }
  if (typeof refererUrl === "string" && /^https?:\/\//i.test(refererUrl)) {
    try {
      const u1 = urlsToQuery[0] ? new URL(urlsToQuery[0]).hostname : "";
      const u2 = new URL(refererUrl).hostname;
      if (u2 && u2 !== u1) {
        urlsToQuery.push(refererUrl);
      }
    } catch (_err) {
      /* ignore malformed referer */
    }
  }
  if (urlsToQuery.length === 0) return undefined;

  const dedup = new Map();
  for (const targetUrl of urlsToQuery) {
    try {
      const list = await chrome.cookies.getAll({ url: targetUrl });
      if (!Array.isArray(list)) continue;
      for (const c of list) {
        if (!c || !c.name) continue;
        const key = `${c.domain || ""}|${c.path || "/"}|${c.name}`;
        if (!dedup.has(key)) {
          dedup.set(key, {
            domain: c.domain || "",
            path: c.path || "/",
            secure: !!c.secure,
            expirationDate: typeof c.expirationDate === "number" ? c.expirationDate : 0,
            name: c.name,
            value: c.value || "",
            httpOnly: !!c.httpOnly,
          });
        }
      }
    } catch (_err) {
      /* ignore cookie access failure on restricted URLs */
    }
  }

  return dedup.size > 0 ? Array.from(dedup.values()) : undefined;
}

function applySettingsToPayload(payload, extras = {}) {
  const out = { ...payload };
  out.concurrent_fragments = currentSettings.concurrentFragments;
  if (currentSettings.downloadDir) {
    out.download_dir = currentSettings.downloadDir;
  }
  const headers = sanitizeHttpHeaders(extras.httpHeaders);
  if (Object.keys(headers).length > 0) {
    out.http_headers = headers;
  }
  if (Array.isArray(extras.cookies) && extras.cookies.length > 0) {
    out.cookies = extras.cookies;
  }
  if (typeof extras.titleHint === "string" && extras.titleHint.trim()) {
    out.title_hint = extras.titleHint.trim();
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Network Media Sniffer (chrome.webRequest)                           */
/* ------------------------------------------------------------------ */

// tabId -> Map<frameId, Map<url, StreamRecord>>
const sniffedMediaByTab = new Map();
// tabId -> normalized hostname (cached for fast synchronous checks)
const tabHostnames = new Map();
// requestId -> { headers, ts }
const pendingRequestHeaders = new Map();

function prunePendingRequestHeaders() {
  if (pendingRequestHeaders.size <= MAX_PENDING_HEADERS) return;
  const cutoff = Date.now() - PENDING_HEADER_TTL_MS;
  for (const [reqId, entry] of pendingRequestHeaders.entries()) {
    if (entry.ts < cutoff || pendingRequestHeaders.size > MAX_PENDING_HEADERS) {
      pendingRequestHeaders.delete(reqId);
    }
  }
}

function getTabHostname(tabId, fallbackUrl) {
  if (tabHostnames.has(tabId)) {
    return tabHostnames.get(tabId);
  }
  if (tabId >= 0 && chrome.tabs && typeof chrome.tabs.get === "function") {
    chrome.tabs.get(tabId).then((tab) => {
      if (tab && tab.url) {
        tabHostnames.set(tabId, RTSettings.normalizeDomain(tab.url));
      }
    }).catch(() => {});
  }
  return fallbackUrl ? RTSettings.normalizeDomain(fallbackUrl) : "";
}

function isTabExcludedForSniffer(tabId, details) {
  if (!currentSettings.overlayEnabled) return true;
  if (!currentSettings.excludedDomains || currentSettings.excludedDomains.length === 0) {
    return false;
  }
  const fallback = details.initiator || details.documentUrl || "";
  const host = getTabHostname(tabId, fallback);
  if (!host) return false;
  return RTSettings.isDomainExcluded(host, currentSettings.excludedDomains);
}

function getFrameStreamMap(tabId, frameId, createIfMissing) {
  let frames = sniffedMediaByTab.get(tabId);
  if (!frames) {
    if (!createIfMissing) return null;
    frames = new Map();
    sniffedMediaByTab.set(tabId, frames);
  }
  let streamMap = frames.get(frameId);
  if (!streamMap) {
    if (!createIfMissing) return null;
    streamMap = new Map();
    frames.set(frameId, streamMap);
  }
  return streamMap;
}

function getFrameStreams(tabId, frameId) {
  const streamMap = getFrameStreamMap(tabId, frameId, false);
  if (!streamMap || streamMap.size === 0) return [];
  return Array.from(streamMap.values()).sort((a, b) => {
    const pDiff = (STREAM_KIND_PRIORITY[a.kind] ?? 99) - (STREAM_KIND_PRIORITY[b.kind] ?? 99);
    if (pDiff !== 0) return pDiff;
    if (a.isMaster !== b.isMaster) return a.isMaster ? -1 : 1;
    if ((a.kind === "video" || a.kind === "audio") && (a.size || 0) !== (b.size || 0)) {
      return (b.size || 0) - (a.size || 0);
    }
    return (b.timestamp || 0) - (a.timestamp || 0);
  });
}

function findSniffedHeaders(tabId, frameId, url) {
  if (tabId == null || !url) return {};
  const streamMap = getFrameStreamMap(tabId, frameId ?? 0, false);
  const direct = streamMap && streamMap.get(url);
  if (direct && direct.httpHeaders) {
    return { ...direct.httpHeaders };
  }
  // Check other frames in the same tab as fallback
  const frames = sniffedMediaByTab.get(tabId);
  if (frames) {
    for (const fMap of frames.values()) {
      const found = fMap.get(url);
      if (found && found.httpHeaders) {
        return { ...found.httpHeaders };
      }
    }
  }
  return {};
}

function pushSniffedMedia(tabId, frameId) {
  if (tabId < 0) return;
  const streams = getFrameStreams(tabId, frameId);
  chrome.tabs.sendMessage(
    tabId,
    { event: "sniffed_media", streams },
    { frameId }
  ).catch(() => {
    // Content script may not be injected yet (or restricted page); it will
    // pull streams on boot via get_frame_media.
  });
}

function upsertSniffedStream(tabId, frameId, record) {
  const streamMap = getFrameStreamMap(tabId, frameId, true);
  const existing = streamMap.get(record.url);

  const mergedHeaders = {
    ...(existing && existing.httpHeaders ? existing.httpHeaders : {}),
    ...(record.httpHeaders || {}),
  };

  const next = {
    url: record.url,
    kind: record.kind,
    contentType: record.contentType || (existing ? existing.contentType : ""),
    size: record.size != null ? record.size : (existing ? existing.size : null),
    httpHeaders: mergedHeaders,
    timestamp: Date.now(),
    isMaster: isMasterManifestUrl(record.url, record.kind),
  };

  const meaningfulChange =
    !existing ||
    existing.kind !== next.kind ||
    (next.contentType && existing.contentType !== next.contentType) ||
    (next.size != null && existing.size !== next.size) ||
    Object.keys(next.httpHeaders).length > Object.keys(existing.httpHeaders || {}).length;

  streamMap.set(record.url, next);

  // Enforce bounded Map (max 40 entries per tabId/frameId)
  if (streamMap.size > MAX_SNIFFED_PER_FRAME) {
    // Drop oldest non-master entry first, otherwise oldest overall
    let victimKey = null;
    for (const [k, v] of streamMap.entries()) {
      if (!v.isMaster) {
        victimKey = k;
        break;
      }
    }
    if (!victimKey) {
      victimKey = streamMap.keys().next().value;
    }
    if (victimKey) {
      streamMap.delete(victimKey);
    }
  }

  if (meaningfulChange) {
    pushSniffedMedia(tabId, frameId);
  }
}

function removeSniffedStream(tabId, frameId, url) {
  const streamMap = getFrameStreamMap(tabId, frameId, false);
  if (!streamMap || !streamMap.has(url)) return;
  streamMap.delete(url);
  pushSniffedMedia(tabId, frameId);
}

function initWebRequestSniffer() {
  if (!chrome.webRequest) return;
  const filter = { urls: ["<all_urls>"] };

  // 1. onBeforeRequest: reset subframe maps on navigation and pre-capture clear manifests/subtitles
  chrome.webRequest.onBeforeRequest.addListener((details) => {
    if (details.tabId < 0) return;
    if (details.type === "sub_frame" && details.frameId > 0) {
      const frames = sniffedMediaByTab.get(details.tabId);
      if (frames) frames.delete(details.frameId);
      return;
    }
    if (isTabExcludedForSniffer(details.tabId, details)) return;

    const urlKind = RTSettings.classifyMediaUrl(details.url, "");
    if (urlKind === "hls" || urlKind === "dash" || urlKind === "subtitle") {
      upsertSniffedStream(details.tabId, details.frameId, {
        url: details.url,
        kind: urlKind,
        contentType: "",
        size: null,
        httpHeaders: {},
      });
    }
  }, filter);

  // 2. onBeforeSendHeaders: capture Referer / Origin / User-Agent per requestId
  const onBeforeSendHeadersHandler = (details) => {
    if (details.tabId < 0) return;
    if (isTabExcludedForSniffer(details.tabId, details)) return;

    const captured = {};
    if (Array.isArray(details.requestHeaders)) {
      for (let i = 0; i < details.requestHeaders.length; i++) {
        const h = details.requestHeaders[i];
        if (!h || typeof h.name !== "string" || typeof h.value !== "string") continue;
        const lower = h.name.toLowerCase();
        if (lower === "referer") captured.Referer = h.value;
        else if (lower === "origin") captured.Origin = h.value;
        else if (lower === "user-agent") captured["User-Agent"] = h.value;
      }
    }

    if (Object.keys(captured).length > 0) {
      pendingRequestHeaders.set(details.requestId, {
        headers: captured,
        ts: Date.now(),
      });
      prunePendingRequestHeaders();

      // If this URL was already pre-captured in onBeforeRequest, enrich its headers now
      const streamMap = getFrameStreamMap(details.tabId, details.frameId, false);
      if (streamMap && streamMap.has(details.url)) {
        const existing = streamMap.get(details.url);
        upsertSniffedStream(details.tabId, details.frameId, {
          ...existing,
          httpHeaders: captured,
        });
      }
    }
  };

  try {
    chrome.webRequest.onBeforeSendHeaders.addListener(
      onBeforeSendHeadersHandler,
      filter,
      ["requestHeaders", "extraHeaders"]
    );
  } catch (_err) {
    chrome.webRequest.onBeforeSendHeaders.addListener(
      onBeforeSendHeadersHandler,
      filter,
      ["requestHeaders"]
    );
  }

  // 3. onHeadersReceived: classify with Content-Type & Content-Length / Content-Range
  const onHeadersReceivedHandler = (details) => {
    const reqMeta = pendingRequestHeaders.get(details.requestId);
    pendingRequestHeaders.delete(details.requestId);

    if (details.tabId < 0) return;
    if (isTabExcludedForSniffer(details.tabId, details)) return;

    const statusCode = details.statusCode || 200;
    if (statusCode >= 400) {
      removeSniffedStream(details.tabId, details.frameId, details.url);
      return;
    }

    const contentType = extractResponseHeader(details.responseHeaders, "content-type");
    const totalSize = parseResponseTotalSize(details.responseHeaders);
    const kind = RTSettings.classifyMediaUrl(details.url, contentType);

    if (!kind) {
      removeSniffedStream(details.tabId, details.frameId, details.url);
      return;
    }

    // Ignore tiny video/audio responses (< 30KB) such as beacons or silent placeholders,
    // while always allowing subtitles, HLS playlists, and DASH manifests.
    if (
      (kind === "video" || kind === "audio") &&
      totalSize != null &&
      totalSize > 0 &&
      totalSize < MIN_MEDIA_BYTES
    ) {
      removeSniffedStream(details.tabId, details.frameId, details.url);
      return;
    }

    upsertSniffedStream(details.tabId, details.frameId, {
      url: details.url,
      kind,
      contentType: contentType ? contentType.split(";")[0].trim().toLowerCase() : "",
      size: totalSize,
      httpHeaders: reqMeta ? reqMeta.headers : {},
    });
  };

  try {
    chrome.webRequest.onHeadersReceived.addListener(
      onHeadersReceivedHandler,
      filter,
      ["responseHeaders", "extraHeaders"]
    );
  } catch (_err) {
    chrome.webRequest.onHeadersReceived.addListener(
      onHeadersReceivedHandler,
      filter,
      ["responseHeaders"]
    );
  }

  const cleanupRequest = (details) => {
    if (details && details.requestId) {
      pendingRequestHeaders.delete(details.requestId);
    }
  };
  chrome.webRequest.onCompleted.addListener(cleanupRequest, filter);
  chrome.webRequest.onErrorOccurred.addListener(cleanupRequest, filter);
}

initWebRequestSniffer();

chrome.tabs.onRemoved.addListener((tabId) => {
  sniffedMediaByTab.delete(tabId);
  tabHostnames.delete(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const url = changeInfo.url || (tab && tab.url);
  if (url) {
    tabHostnames.set(tabId, RTSettings.normalizeDomain(url));
  }
  if (changeInfo.status === "loading") {
    sniffedMediaByTab.delete(tabId);
  }
});

/* ------------------------------------------------------------------ */
/* Native Messaging Port & State                                       */
/* ------------------------------------------------------------------ */

/** @type {chrome.runtime.Port|null} */
let nativePort = null;

/**
 * In-flight popup probe tracking (in-memory only; cleared on disconnect).
 * pendingProbes: reqId -> { cacheKey, url, kind: "info" | "playlist" }
 * inFlightByKey: cacheKey -> { info?: reqId, playlist?: reqId }
 */
const pendingProbes = new Map();
const inFlightByKey = new Map();

/**
 * In-flight on-page content-script media probes with automatic fallback chain.
 * mediaProbes: nativeReqId -> { clientId, tabId, frameId, candidates, index, currentUrl, cacheKey, httpHeaders, titleHint }
 */
const mediaProbes = new Map();

function markProbeInFlight(reqId, cacheKey, url, kind) {
  pendingProbes.set(reqId, { cacheKey, url, kind });
  let entry = inFlightByKey.get(cacheKey);
  if (!entry) {
    entry = {};
    inFlightByKey.set(cacheKey, entry);
  }
  entry[kind] = reqId;
}

function clearProbeInFlight(reqId) {
  const meta = pendingProbes.get(reqId);
  if (!meta) return null;
  pendingProbes.delete(reqId);
  const entry = inFlightByKey.get(meta.cacheKey);
  if (entry && entry[meta.kind] === reqId) {
    delete entry[meta.kind];
    if (!entry.info && !entry.playlist) {
      inFlightByKey.delete(meta.cacheKey);
    }
  }
  return meta;
}

function clearAllInFlightProbes(disconnectErr) {
  pendingProbes.clear();
  inFlightByKey.clear();

  if (mediaProbes.size > 0) {
    for (const meta of mediaProbes.values()) {
      if (meta.timeoutTimer) clearTimeout(meta.timeoutTimer);
      sendMediaProbeResult(meta.tabId, meta.frameId, {
        id: meta.clientId,
        url: meta.currentUrl,
        ok: false,
        error: disconnectErr || "Bridge disconnected",
      });
    }
    mediaProbes.clear();
  }
}

function getProbingStatus(cacheKey) {
  const entry = cacheKey ? inFlightByKey.get(cacheKey) : null;
  return {
    info: !!(entry && entry.info),
    playlist: !!(entry && entry.playlist),
  };
}

function setPageCacheField(cacheKey, field, value) {
  if (!cacheKey) return;
  if (!state.pageCache || typeof state.pageCache !== "object") {
    state.pageCache = {};
  }
  const existing = state.pageCache[cacheKey] || {};
  state.pageCache[cacheKey] = {
    ...existing,
    [field]: value,
    updatedAt: Date.now(),
  };

  const keys = Object.keys(state.pageCache);
  if (keys.length > MAX_CACHE_ENTRIES) {
    keys.sort((a, b) => (state.pageCache[a]?.updatedAt || 0) - (state.pageCache[b]?.updatedAt || 0));
    const toDrop = keys.length - MAX_CACHE_ENTRIES;
    for (let i = 0; i < toDrop; i++) {
      delete state.pageCache[keys[i]];
    }
  }
}

/** In-memory mirror of chrome.storage.session, kept for quick sync reads. */
let state = {
  connected: false,
  lastError: null,
  currentUrl: null,
  info: null,         // last "info" payload from popup probe
  progress: null,     // last "progress" payload (backward-compat for popup)
  result: null,       // last "finished" payload
  currentJobId: null, // id of the in-flight popup/playlist download job
  activeJobs: {},     // jobId -> { id, url, kind, title, tabId, frameId, mediaId, status, progress, startedAt }
  log: [],            // rolling console-style log for the popup's terminal view
  pageCache: {},      // normalizedUrl -> { info?, playlist?: { is_playlist, info?, entries? }, updatedAt }

  // Playlist queue state
  playlist: {
    url: null,
    info: null,
    entries: [],
    currentIndex: -1,
    completedCount: 0,
    cooldownSeconds: 5,
    downloadType: "video",
    downloadOpts: {},
    status: "idle",
  },
};

function getFrameActiveJobs(tabId, frameId) {
  if (!state.activeJobs || tabId == null) return [];
  const fid = frameId != null ? frameId : 0;
  return Object.values(state.activeJobs).filter(
    (job) => job && job.tabId === tabId && (job.frameId ?? 0) === fid
  );
}

function registerActiveJob(jobInfo) {
  if (!state.activeJobs || typeof state.activeJobs !== "object") {
    state.activeJobs = {};
  }
  state.activeJobs[jobInfo.id] = {
    id: jobInfo.id,
    url: jobInfo.url || "",
    kind: jobInfo.kind || "video",
    title: jobInfo.title || jobInfo.url || "",
    tabId: jobInfo.tabId != null ? jobInfo.tabId : null,
    frameId: jobInfo.frameId != null ? jobInfo.frameId : null,
    mediaId: jobInfo.mediaId || null,
    status: "starting",
    progress: null,
    startedAt: Date.now(),
  };
  updateKeepAlive();
  return state.activeJobs[jobInfo.id];
}

function removeActiveJob(jobId) {
  if (!jobId || !state.activeJobs) return null;
  const job = state.activeJobs[jobId] || null;
  delete state.activeJobs[jobId];
  return job;
}

function notifyJobTab(job, type, data) {
  if (!job || job.tabId == null) return;
  const opts = job.frameId != null ? { frameId: job.frameId } : undefined;
  chrome.tabs.sendMessage(
    job.tabId,
    {
      event: "job_update",
      jobId: job.id,
      mediaId: job.mediaId,
      type,
      data,
    },
    opts
  ).catch(() => {
    // Tab or frame may have closed or navigated away.
  });
}

function sendMediaProbeResult(tabId, frameId, payload) {
  if (tabId == null) return;
  const opts = frameId != null ? { frameId } : undefined;
  chrome.tabs.sendMessage(
    tabId,
    {
      event: "media_probe_result",
      ...payload,
    },
    opts
  ).catch(() => {});
}

function pushLog(line) {
  const stamped = `[${new Date().toLocaleTimeString()}] ${line}`;
  state.log.push(stamped);
  if (state.log.length > 200) state.log.shift();
  persistState();
}

const PROGRESS_PERSIST_MS = 1000;
let lastProgressPersistAt = 0;
let progressPersistTimer = null;
let stateRestored = false;
let pendingPersistAfterRestore = false;

function persistState() {
  if (!stateRestored) {
    pendingPersistAfterRestore = true;
    return;
  }
  if (progressPersistTimer) {
    clearTimeout(progressPersistTimer);
    progressPersistTimer = null;
  }
  lastProgressPersistAt = Date.now();
  chrome.storage.session.set({ retrotubeState: state }).catch(() => {});
}

function persistProgressState() {
  const elapsed = Date.now() - lastProgressPersistAt;
  if (elapsed >= PROGRESS_PERSIST_MS) {
    persistState();
  } else if (!progressPersistTimer) {
    progressPersistTimer = setTimeout(() => {
      progressPersistTimer = null;
      persistState();
    }, PROGRESS_PERSIST_MS - elapsed);
  }
}

async function restoreState() {
  try {
    const saved = await chrome.storage.session.get("retrotubeState");
    if (saved && saved.retrotubeState) {
      const restored = saved.retrotubeState;
      if (!restored.playlist) {
        restored.playlist = { ...state.playlist };
      }
      if (!restored.pageCache || typeof restored.pageCache !== "object") {
        restored.pageCache = {};
      }
      if (!restored.activeJobs || typeof restored.activeJobs !== "object") {
        restored.activeJobs = {};
      }
      state = {
        ...state,
        ...restored,
        pageCache: { ...restored.pageCache, ...state.pageCache },
        activeJobs: { ...restored.activeJobs, ...state.activeJobs },
        log: restored.log && restored.log.length ? [...restored.log, ...state.log].slice(-200) : state.log,
      };
      updateKeepAlive();
    }
  } catch (_err) {
    /* storage.session may not be ready yet on very first install */
  } finally {
    stateRestored = true;
    if (pendingPersistAfterRestore) {
      pendingPersistAfterRestore = false;
      persistState();
    }
  }
}
const stateReady = restoreState();

function broadcast(event, data) {
  chrome.runtime.sendMessage({ event, data }).catch(() => {
    // No popup is open right now — state is already persisted.
  });
}

/* ------------------------------------------------------------------ */
/* Playlist Queue                                                      */
/* ------------------------------------------------------------------ */

function resetPlaylistState() {
  state.playlist.url = null;
  state.playlist.info = null;
  state.playlist.entries = [];
  state.playlist.currentIndex = -1;
  state.playlist.completedCount = 0;
  state.playlist.status = "idle";
}

async function advancePlaylistQueue() {
  await settingsReady;
  const pl = state.playlist;
  if (pl.status !== "running") return;

  const nextIndex = pl.currentIndex + 1;
  if (nextIndex >= pl.entries.length) {
    finishPlaylist();
    return;
  }

  pl.currentIndex = nextIndex;
  const entry = pl.entries[pl.currentIndex];
  const jobId = uid();

  state.currentJobId = jobId;
  state.currentUrl = entry.url;
  const kind =
    pl.downloadType === "audio" ? "audio" :
    pl.downloadType === "subtitles" ? "subtitle" :
    "video";

  registerActiveJob({
    id: jobId,
    url: entry.url,
    kind,
    title: entry.title || entry.url,
    tabId: null,
    frameId: null,
    mediaId: null,
  });

  const action =
    pl.downloadType === "audio" ? "download_audio" :
    pl.downloadType === "subtitles" ? "download_subtitle" :
    "download_video";

  const rawPayload = {
    action,
    id: jobId,
    url: entry.url,
    ...pl.downloadOpts,
  };
  if (action === "download_video" && !rawPayload.video_format) {
    rawPayload.video_format = pl.downloadOpts?.videoFormat || currentSettings.defaultVideoFormat;
  }

  const cookies = await resolveCookiesForUrl(entry.url);
  const payload = applySettingsToPayload(rawPayload, {
    cookies,
    titleHint: entry.title,
  });

  pushLog(`Playlist [${pl.currentIndex + 1}/${pl.entries.length}]: "${entry.title}"`);
  sendToNative(payload);

  broadcast("playlist_progress", {
    currentIndex: pl.currentIndex,
    completedCount: pl.completedCount,
    totalCount: pl.entries.length,
    currentTitle: entry.title,
    status: "downloading",
  });
  persistState();
}

function finishPlaylist() {
  const pl = state.playlist;
  pushLog(`Playlist done: ${pl.completedCount}/${pl.entries.length} videos downloaded.`);
  broadcast("playlist_finished", {
    completedCount: pl.completedCount,
    totalCount: pl.entries.length,
    status: "finished",
  });
  state.currentJobId = null;
  resetPlaylistState();
  updateKeepAlive();
  persistState();
}

/* ------------------------------------------------------------------ */
/* Native Host Connection & Message Routing                            */
/* ------------------------------------------------------------------ */

function ensureNativePort() {
  if (nativePort) return nativePort;

  pushLog(`Connecting to local bridge (${HOST_NAME})...`);
  try {
    nativePort = chrome.runtime.connectNative(HOST_NAME);
  } catch (err) {
    state.connected = false;
    state.lastError = String(err);
    pushLog(`ERROR launching native host: ${err}`);
    broadcast("connection", { connected: false, error: String(err) });
    nativePort = null;
    return null;
  }

  state.connected = true;
  state.lastError = null;
  persistState();
  broadcast("connection", { connected: true });

  nativePort.onMessage.addListener((msg) => {
    handleNativeMessage(msg);
  });

  nativePort.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError
      ? chrome.runtime.lastError.message
      : "Bridge disconnected";
    clearAllInFlightProbes(err);

    // Notify any active overlay jobs that the bridge disconnected and clear stale jobs
    const activeList = Object.values(state.activeJobs || {});
    for (const job of activeList) {
      if (job.tabId != null) {
        notifyJobTab(job, "error", { id: job.id, type: "error", message: err });
      }
    }
    state.activeJobs = {};
    state.currentJobId = null;
    state.progress = null;
    updateKeepAlive();

    state.connected = false;
    state.lastError = err;
    pushLog(`Bridge disconnected: ${err}`);
    broadcast("connection", { connected: false, error: err });
    nativePort = null;
  });

  return nativePort;
}

function sendToNative(payload) {
  const port = ensureNativePort();
  if (!port) return false;
  try {
    port.postMessage(payload);
    return true;
  } catch (err) {
    pushLog(`ERROR sending to bridge: ${err}`);
    return false;
  }
}

async function runNextMediaProbeCandidate(task) {
  await settingsReady;
  const candidateUrl = task.candidates[task.index];
  if (!candidateUrl) {
    sendMediaProbeResult(task.tabId, task.frameId, {
      id: task.clientId,
      url: task.currentUrl || "",
      ok: false,
      error: "No valid media URL to probe.",
    });
    return false;
  }

  const sniffedHeaders = findSniffedHeaders(task.tabId, task.frameId, candidateUrl);
  const mergedHeaders = {
    ...sanitizeHttpHeaders(task.httpHeaders),
    ...sanitizeHttpHeaders(sniffedHeaders),
  };
  const cookies = await resolveCookiesForUrl(candidateUrl, mergedHeaders.Referer);

  const nativeReqId = uid();
  const cacheKey = normalizeCacheUrl(candidateUrl);
  const timeoutTimer = setTimeout(() => {
    const meta = mediaProbes.get(nativeReqId);
    if (!meta) return;
    mediaProbes.delete(nativeReqId);
    if (meta.index + 1 < meta.candidates.length) {
      pushLog(
        `Media probe timed out for ${meta.currentUrl}; trying fallback (${meta.index + 2}/${meta.candidates.length})...`
      );
      runNextMediaProbeCandidate({
        ...meta,
        timeoutTimer: null,
        index: meta.index + 1,
      });
    } else {
      pushLog(`Media probe timed out: ${meta.currentUrl}`);
      sendMediaProbeResult(meta.tabId, meta.frameId, {
        id: meta.clientId,
        url: meta.currentUrl,
        ok: false,
        error: "Probe timed out.",
      });
    }
  }, MEDIA_PROBE_TIMEOUT_MS);

  mediaProbes.set(nativeReqId, {
    ...task,
    currentUrl: candidateUrl,
    cacheKey,
    timeoutTimer,
  });

  pushLog(`Probing media (${task.index + 1}/${task.candidates.length}): ${candidateUrl}`);
  const payload = applySettingsToPayload(
    { action: "probe", id: nativeReqId, url: candidateUrl, reject_playlist: true },
    {
      httpHeaders: mergedHeaders,
      cookies,
      titleHint: task.titleHint,
    }
  );

  const ok = sendToNative(payload);
  if (!ok) {
    clearTimeout(timeoutTimer);
    mediaProbes.delete(nativeReqId);
    sendMediaProbeResult(task.tabId, task.frameId, {
      id: task.clientId,
      url: candidateUrl,
      ok: false,
      error: state.lastError || "Bridge not connected.",
    });
  }
  return ok;
}

function handleNativeMessage(msg) {
  const type = msg.type;

  if (type === "info") {
    // Check if this belongs to an on-page content-script media probe
    if (msg.id && mediaProbes.has(msg.id)) {
      const meta = mediaProbes.get(msg.id);
      if (meta.timeoutTimer) clearTimeout(meta.timeoutTimer);
      mediaProbes.delete(msg.id);
      if (meta.cacheKey) {
        setPageCacheField(meta.cacheKey, "info", msg);
      }
      pushLog(`Got media info: "${msg.title || "unknown title"}"`);
      sendMediaProbeResult(meta.tabId, meta.frameId, {
        id: meta.clientId,
        url: meta.currentUrl,
        ok: true,
        info: msg,
      });
      persistState();
      return;
    }

    const probeMeta = clearProbeInFlight(msg.id);
    const cacheKey = probeMeta ? probeMeta.cacheKey : normalizeCacheUrl(state.currentUrl);
    if (cacheKey) {
      setPageCacheField(cacheKey, "info", msg);
    }
    state.info = msg;
    pushLog(`Got video info: "${msg.title || "unknown title"}"`);
    broadcast("info", { ...msg, _cacheKey: cacheKey });
  } else if (type === "progress") {
    const job = msg.id && state.activeJobs ? state.activeJobs[msg.id] : null;
    if (job) {
      job.status = msg.stage === "stopping" ? "stopping" : (msg.status || "downloading");
      job.progress = msg;
      notifyJobTab(job, "progress", msg);
    }

    const isOverlayJob = !!(job && job.tabId != null);
    if (!isOverlayJob || state.currentJobId === msg.id) {
      state.progress = msg;
    }

    broadcast("progress", {
      ...msg,
      activeJobs: state.activeJobs,
      _isOverlayJob: isOverlayJob,
    });

    if (msg.status === "downloading") {
      persistProgressState();
      return;
    }
  } else if (type === "finished") {
    const job = removeActiveJob(msg.id);
    const isOverlayJob = !!(job && job.tabId != null);
    if (job) {
      notifyJobTab(job, "finished", msg);
    }

    if (!isOverlayJob || state.currentJobId === msg.id) {
      state.progress = null;
    }
    state.result = msg;
    pushLog(`Finished: ${msg.filepath || msg.message || "done"}`);
    broadcast("finished", {
      ...msg,
      activeJobs: state.activeJobs,
      _isOverlayJob: isOverlayJob,
    });

    if (state.playlist.status === "running" && state.currentJobId === msg.id) {
      state.playlist.completedCount++;
      state.currentJobId = null;
      persistState();
      broadcast("playlist_progress", {
        currentIndex: state.playlist.currentIndex,
        completedCount: state.playlist.completedCount,
        totalCount: state.playlist.entries.length,
        status: "cooldown",
      });
      const delayMin = Math.max(0, state.playlist.cooldownSeconds) / 60;
      chrome.alarms.create(PLAYLIST_COOLDOWN_ALARM, { delayInMinutes: delayMin });
    } else {
      if (state.currentJobId === msg.id) {
        state.currentJobId = null;
      }
      updateKeepAlive();
    }
  } else if (type === "cancelled") {
    const job = removeActiveJob(msg.id);
    const isOverlayJob = !!(job && job.tabId != null);
    if (job) {
      notifyJobTab(job, "cancelled", msg);
    }

    if (!isOverlayJob || state.currentJobId === msg.id) {
      state.progress = null;
    }
    pushLog(`Cancelled: ${msg.message || "download stopped and removed"}`);
    broadcast("cancelled", {
      ...msg,
      activeJobs: state.activeJobs,
      _isOverlayJob: isOverlayJob,
    });

    if (state.playlist.status === "running" && state.currentJobId === msg.id) {
      state.playlist.status = "stopped";
      state.currentJobId = null;
      broadcast("playlist_finished", {
        completedCount: state.playlist.completedCount,
        totalCount: state.playlist.entries.length,
        status: "stopped",
      });
      resetPlaylistState();
      updateKeepAlive();
    } else {
      if (state.currentJobId === msg.id) {
        state.currentJobId = null;
      }
      updateKeepAlive();
    }
  } else if (type === "error") {
    // Check if this error belongs to an on-page content-script media probe
    if (msg.id && mediaProbes.has(msg.id)) {
      const meta = mediaProbes.get(msg.id);
      if (meta.timeoutTimer) clearTimeout(meta.timeoutTimer);
      mediaProbes.delete(msg.id);

      if (meta.index + 1 < meta.candidates.length) {
        pushLog(
          `Media probe failed for ${meta.currentUrl}; trying fallback (${meta.index + 2}/${meta.candidates.length})...`
        );
        runNextMediaProbeCandidate({
          ...meta,
          timeoutTimer: null,
          index: meta.index + 1,
        });
      } else {
        pushLog(`Media probe error: ${msg.message || "Probe failed"}`);
        sendMediaProbeResult(meta.tabId, meta.frameId, {
          id: meta.clientId,
          url: meta.currentUrl,
          ok: false,
          error: msg.message || "Could not probe media.",
        });
      }
      persistState();
      return;
    }

    const probeMeta = clearProbeInFlight(msg.id);
    if (probeMeta) {
      pushLog(`ERROR: ${msg.message}`);
      broadcast("error", {
        ...msg,
        _probeKind: probeMeta.kind,
        _cacheKey: probeMeta.cacheKey,
      });
    } else {
      const job = removeActiveJob(msg.id);
      const isOverlayJob = !!(job && job.tabId != null);
      if (job) {
        notifyJobTab(job, "error", msg);
      }

      if (!isOverlayJob || state.currentJobId === msg.id) {
        state.progress = null;
      }
      pushLog(`ERROR: ${msg.message}`);
      broadcast("error", {
        ...msg,
        activeJobs: state.activeJobs,
        _isOverlayJob: isOverlayJob,
      });

      if (state.playlist.status === "running" && state.currentJobId === msg.id) {
        pushLog("Skipping playlist item due to error, continuing...");
        state.currentJobId = null;
        persistState();
        const delayMin = Math.max(0, state.playlist.cooldownSeconds) / 60;
        chrome.alarms.create(PLAYLIST_COOLDOWN_ALARM, { delayInMinutes: delayMin });
      } else {
        if (state.currentJobId === msg.id) {
          state.currentJobId = null;
        }
        updateKeepAlive();
      }
    }
  } else if (type === "playlist_info") {
    const probeMeta = clearProbeInFlight(msg.id);
    const cacheKey = probeMeta ? probeMeta.cacheKey : normalizeCacheUrl(state.currentUrl);
    const isPlaylist = msg.is_playlist !== false;
    if (cacheKey) {
      if (isPlaylist) {
        setPageCacheField(cacheKey, "playlist", {
          is_playlist: true,
          info: {
            title: msg.title,
            uploader: msg.uploader,
            video_count: msg.entry_count || msg.video_count,
          },
          entries: msg.entries || [],
        });
      } else {
        setPageCacheField(cacheKey, "playlist", { is_playlist: false });
      }
    }
    if (isPlaylist && state.playlist.status !== "running") {
      state.playlist.info = {
        title: msg.title,
        uploader: msg.uploader,
        video_count: msg.entry_count || msg.video_count,
      };
      state.playlist.entries = msg.entries || [];
      state.playlist.url = probeMeta ? probeMeta.url : state.currentUrl;
      pushLog(`Got playlist info: "${msg.title || "untitled"}" — ${state.playlist.entries.length} videos`);
    }
    broadcast("playlist_info", { ...msg, _cacheKey: cacheKey });
  } else if (type === "log") {
    pushLog(msg.message);
  } else {
    pushLog(`Unrecognized message from bridge: ${JSON.stringify(msg)}`);
  }
  persistState();
}

async function startProbeForUrl(url, reqId, kind, force = false) {
  await settingsReady;
  const cacheKey = normalizeCacheUrl(url);
  if (!cacheKey) return false;
  const existingInFlight = inFlightByKey.get(cacheKey);
  if (!force && existingInFlight && existingInFlight[kind]) {
    return true;
  }
  const action = kind === "playlist" ? "probe_playlist" : "probe";
  markProbeInFlight(reqId, cacheKey, url, kind);
  pushLog(kind === "playlist" ? `Probing playlist: ${url}` : `Probing: ${url}`);

  const cookies = kind === "info" ? await resolveCookiesForUrl(url) : undefined;
  const payload = kind === "info"
    ? applySettingsToPayload({ action, id: reqId, url }, { cookies })
    : { action, id: reqId, url };

  const ok = sendToNative(payload);
  if (!ok) {
    clearProbeInFlight(reqId);
  }
  return ok;
}

/* ------------------------------------------------------------------ */
/* Extension Message Router (Popup & Content Scripts)                  */
/* ------------------------------------------------------------------ */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.cmd) return;

  switch (msg.cmd) {
    case "get_state": {
      Promise.all([stateReady, settingsReady]).then(() => {
        const cacheKey = msg.url ? normalizeCacheUrl(msg.url) : "";
        const cachedPage = cacheKey && state.pageCache ? (state.pageCache[cacheKey] || null) : null;
        sendResponse({
          ...state,
          activeJobs: state.activeJobs || {},
          settings: currentSettings,
          cacheKey,
          cachedPage,
          probing: getProbingStatus(cacheKey),
        });
      });
      return true;
    }

    case "probe": {
      Promise.all([stateReady, settingsReady]).then(async () => {
        state.currentUrl = msg.url;
        state.result = null;
        const ok = await startProbeForUrl(msg.url, msg.id || uid(), "info", !!msg.force);
        sendResponse({ ok });
      });
      return true;
    }

    case "refresh_page": {
      Promise.all([stateReady, settingsReady]).then(async () => {
        if (state.currentJobId || state.playlist.status === "running") {
          sendResponse({ ok: false, reason: "download_active" });
          return;
        }
        const cacheKey = normalizeCacheUrl(msg.url);
        if (cacheKey && state.pageCache) {
          delete state.pageCache[cacheKey];
        }
        const prevInFlight = inFlightByKey.get(cacheKey);
        if (prevInFlight) {
          if (prevInFlight.info) pendingProbes.delete(prevInFlight.info);
          if (prevInFlight.playlist) pendingProbes.delete(prevInFlight.playlist);
          inFlightByKey.delete(cacheKey);
        }
        state.currentUrl = msg.url;
        state.info = null;
        state.result = null;
        state.playlist.info = null;
        state.playlist.entries = [];
        state.playlist.url = null;
        persistState();

        const okInfo = await startProbeForUrl(msg.url, uid(), "info", true);
        const okPlaylist = await startProbeForUrl(msg.url, uid(), "playlist", true);
        sendResponse({ ok: okInfo && okPlaylist, cacheKey });
      });
      return true;
    }

    case "download_video": {
      Promise.all([stateReady, settingsReady]).then(async () => {
        const jobId = msg.id || uid();
        const videoFormat = msg.videoFormat || currentSettings.defaultVideoFormat || "mp4";
        state.currentJobId = jobId;
        registerActiveJob({
          id: jobId,
          url: msg.url,
          kind: "video",
          title: state.info?.title || msg.url,
          tabId: null,
          frameId: null,
          mediaId: null,
        });

        const cookies = await resolveCookiesForUrl(msg.url);
        const payload = applySettingsToPayload(
          {
            action: "download_video",
            id: jobId,
            url: msg.url,
            height: msg.height || "best",
            height_label: msg.heightLabel || (msg.height && msg.height !== "best" ? `${msg.height}p` : "best"),
            video_format: videoFormat,
          },
          { cookies }
        );

        pushLog(`Requesting video download @ ${payload.height_label} (${videoFormat.toUpperCase()}): ${msg.url}`);
        const ok = sendToNative(payload);
        if (!ok) {
          removeActiveJob(jobId);
          if (state.currentJobId === jobId) state.currentJobId = null;
          updateKeepAlive();
        }
        persistState();
        sendResponse({ ok, jobId });
      });
      return true;
    }

    case "download_audio": {
      Promise.all([stateReady, settingsReady]).then(async () => {
        const jobId = msg.id || uid();
        const format = msg.format || currentSettings.defaultAudioFormat || "mp3";
        const quality = msg.quality || currentSettings.defaultAudioQuality || "best";
        state.currentJobId = jobId;
        registerActiveJob({
          id: jobId,
          url: msg.url,
          kind: "audio",
          title: state.info?.title || msg.url,
          tabId: null,
          frameId: null,
          mediaId: null,
        });

        const cookies = await resolveCookiesForUrl(msg.url);
        const payload = applySettingsToPayload(
          {
            action: "download_audio",
            id: jobId,
            url: msg.url,
            format,
            quality,
          },
          { cookies }
        );

        pushLog(`Requesting audio download (${format}, ${quality}): ${msg.url}`);
        const ok = sendToNative(payload);
        if (!ok) {
          removeActiveJob(jobId);
          if (state.currentJobId === jobId) state.currentJobId = null;
          updateKeepAlive();
        }
        persistState();
        sendResponse({ ok, jobId });
      });
      return true;
    }

    case "download_subtitle": {
      Promise.all([stateReady, settingsReady]).then(async () => {
        const jobId = msg.id || uid();
        const subFormat = msg.subFormat || currentSettings.defaultSubFormat || "srt";
        state.currentJobId = jobId;
        registerActiveJob({
          id: jobId,
          url: msg.url,
          kind: "subtitle",
          title: state.info?.title || msg.url,
          tabId: null,
          frameId: null,
          mediaId: null,
        });

        const cookies = await resolveCookiesForUrl(msg.url);
        const payload = applySettingsToPayload(
          {
            action: "download_subtitle",
            id: jobId,
            url: msg.url,
            lang: msg.lang,
            sub_format: subFormat,
            auto: !!msg.auto,
          },
          { cookies }
        );

        pushLog(`Requesting subtitles (${msg.lang}, ${subFormat}${msg.auto ? ", auto-generated" : ""}): ${msg.url}`);
        const ok = sendToNative(payload);
        if (!ok) {
          removeActiveJob(jobId);
          if (state.currentJobId === jobId) state.currentJobId = null;
          updateKeepAlive();
        }
        persistState();
        sendResponse({ ok, jobId });
      });
      return true;
    }

    case "probe_playlist": {
      Promise.all([stateReady, settingsReady]).then(async () => {
        state.currentUrl = msg.url;
        const ok = await startProbeForUrl(msg.url, msg.id || uid(), "playlist", !!msg.force);
        sendResponse({ ok });
      });
      return true;
    }

    case "start_playlist": {
      Promise.all([stateReady, settingsReady]).then(() => {
        const cacheKey = msg.url ? normalizeCacheUrl(msg.url) : normalizeCacheUrl(state.currentUrl);
        const cachedPl = cacheKey && state.pageCache && state.pageCache[cacheKey]?.playlist;
        if (cachedPl && cachedPl.is_playlist && Array.isArray(cachedPl.entries) && cachedPl.entries.length > 0) {
          state.playlist.url = msg.url || state.currentUrl;
          state.playlist.info = cachedPl.info || null;
          state.playlist.entries = cachedPl.entries;
        }
        state.playlist.status = "running";
        state.playlist.currentIndex = -1;
        state.playlist.completedCount = 0;
        state.playlist.downloadType = msg.downloadType || "video";
        state.playlist.downloadOpts = msg.downloadOpts || {};
        state.playlist.cooldownSeconds = msg.cooldownSeconds != null ? msg.cooldownSeconds : 5;
        pushLog(`Starting playlist download (${state.playlist.entries.length} videos, cooldown ${state.playlist.cooldownSeconds}s)`);
        advancePlaylistQueue();
        sendResponse({ ok: true });
      });
      return true;
    }

    case "stop_playlist": {
      if (state.currentJobId) {
        sendToNative({ action: "cancel_job", id: uid(), job_id: state.currentJobId });
        removeActiveJob(state.currentJobId);
        state.currentJobId = null;
      }
      chrome.alarms.clear(PLAYLIST_COOLDOWN_ALARM);
      state.playlist.status = "stopped";
      pushLog("Playlist download stopped by user.");
      broadcast("playlist_finished", {
        completedCount: state.playlist.completedCount,
        totalCount: state.playlist.entries.length,
        status: "stopped",
      });
      resetPlaylistState();
      updateKeepAlive();
      persistState();
      sendResponse({ ok: true });
      return true;
    }

    case "cancel_job": {
      const targetJobId = msg.jobId;
      if (targetJobId && state.activeJobs && state.activeJobs[targetJobId]) {
        state.activeJobs[targetJobId].status = "stopping";
      }
      pushLog(`Stopping job ${targetJobId}...`);
      const ok = sendToNative({ action: "cancel_job", id: uid(), job_id: targetJobId });
      sendResponse({ ok });
      return true;
    }

    case "reconnect": {
      if (nativePort) {
        try { nativePort.disconnect(); } catch (_err) {}
        nativePort = null;
      }
      const port = ensureNativePort();
      sendResponse({ ok: !!port });
      return true;
    }

    /* ---------------- Content-Script Commands ---------------- */

    case "get_frame_media": {
      Promise.all([stateReady, settingsReady]).then(() => {
        const tabId = sender.tab ? sender.tab.id : null;
        const frameId = sender.frameId != null ? sender.frameId : 0;
        if (tabId != null && sender.tab && sender.tab.url) {
          tabHostnames.set(tabId, RTSettings.normalizeDomain(sender.tab.url));
        }
        const streams = tabId != null ? getFrameStreams(tabId, frameId) : [];
        const activeJobs = tabId != null ? getFrameActiveJobs(tabId, frameId) : [];
        sendResponse({
          ok: true,
          streams,
          activeJobs,
          settings: currentSettings,
        });
      });
      return true;
    }

    case "probe_media": {
      Promise.all([stateReady, settingsReady]).then(async () => {
        const tabId = sender.tab ? sender.tab.id : null;
        const frameId = sender.frameId != null ? sender.frameId : 0;
        const clientId = msg.id || uid();

        const candidates = [];
        const seen = new Set();
        const rawList = [
          msg.url,
          ...(Array.isArray(msg.fallbackUrls) ? msg.fallbackUrls : []),
        ];
        for (const item of rawList) {
          if (typeof item === "string") {
            const trimmed = item.trim();
            if (/^https?:\/\//i.test(trimmed) && !seen.has(trimmed)) {
              seen.add(trimmed);
              candidates.push(trimmed);
            }
          }
        }

        if (candidates.length === 0) {
          sendMediaProbeResult(tabId, frameId, {
            id: clientId,
            url: msg.url || "",
            ok: false,
            error: "No valid http(s) media URL to probe.",
          });
          sendResponse({ ok: false });
          return;
        }

        // Return cached probe result for primary candidate unless force === true
        if (!msg.force) {
          const primaryKey = normalizeCacheUrl(candidates[0]);
          const cachedInfo = primaryKey && state.pageCache && state.pageCache[primaryKey]?.info;
          if (cachedInfo) {
            sendMediaProbeResult(tabId, frameId, {
              id: clientId,
              url: candidates[0],
              ok: true,
              info: cachedInfo,
            });
            sendResponse({ ok: true, cached: true });
            return;
          }
        }

        const ok = await runNextMediaProbeCandidate({
          clientId,
          tabId,
          frameId,
          candidates,
          index: 0,
          httpHeaders: msg.httpHeaders || null,
          titleHint: msg.titleHint || "",
        });
        sendResponse({ ok });
      });
      return true;
    }

    case "start_media_download": {
      Promise.all([stateReady, settingsReady]).then(async () => {
        const tabId = sender.tab ? sender.tab.id : null;
        const frameId = sender.frameId != null ? sender.frameId : 0;
        const jobId = msg.id || uid();
        const downloadKind = msg.downloadKind || "video";

        if (!msg.url || typeof msg.url !== "string") {
          sendResponse({ ok: false, jobId, error: "Missing download URL." });
          return;
        }

        const sniffedHeaders = findSniffedHeaders(tabId, frameId, msg.url);
        const mergedHeaders = {
          ...sanitizeHttpHeaders(msg.httpHeaders),
          ...sanitizeHttpHeaders(sniffedHeaders),
        };
        const cookies = await resolveCookiesForUrl(msg.url, mergedHeaders.Referer);

        let rawPayload;
        if (downloadKind === "audio") {
          rawPayload = {
            action: "download_audio",
            id: jobId,
            url: msg.url,
            format: msg.format || currentSettings.defaultAudioFormat || "mp3",
            quality: msg.quality || currentSettings.defaultAudioQuality || "best",
          };
        } else if (downloadKind === "subtitle") {
          rawPayload = {
            action: "download_subtitle",
            id: jobId,
            url: msg.url,
            lang: msg.lang || "en",
            sub_format: msg.subFormat || currentSettings.defaultSubFormat || "srt",
            auto: !!msg.auto,
          };
        } else if (downloadKind === "direct_subtitle") {
          rawPayload = {
            action: "download_direct_subtitle",
            id: jobId,
            url: msg.url,
            lang: msg.lang || "und",
            sub_format: msg.subFormat || currentSettings.defaultSubFormat || "srt",
          };
        } else {
          const height = msg.height || currentSettings.defaultVideoQuality || "best";
          const videoFormat = msg.videoFormat || currentSettings.defaultVideoFormat || "mp4";
          rawPayload = {
            action: "download_video",
            id: jobId,
            url: msg.url,
            height,
            height_label: msg.heightLabel || (height !== "best" ? `${height}p` : "best"),
            video_format: videoFormat,
          };
        }

        const payload = applySettingsToPayload(rawPayload, {
          httpHeaders: mergedHeaders,
          cookies,
          titleHint: msg.titleHint,
        });

        registerActiveJob({
          id: jobId,
          url: msg.url,
          kind: downloadKind,
          title: msg.titleHint || msg.url,
          tabId,
          frameId,
          mediaId: msg.mediaId || null,
        });

        pushLog(`On-page ${downloadKind} download (${jobId.slice(0, 8)}): ${msg.url}`);
        const ok = sendToNative(payload);
        if (!ok) {
          removeActiveJob(jobId);
          updateKeepAlive();
        }
        persistState();
        broadcast("active_jobs", { activeJobs: state.activeJobs });
        sendResponse({ ok, jobId });
      });
      return true;
    }

    case "cancel_media_job": {
      const targetJobId = msg.jobId;
      if (!targetJobId) {
        sendResponse({ ok: false });
        return true;
      }
      if (state.activeJobs && state.activeJobs[targetJobId]) {
        state.activeJobs[targetJobId].status = "stopping";
        persistState();
      }
      pushLog(`Stopping on-page job ${targetJobId}...`);
      const ok = sendToNative({ action: "cancel_job", id: uid(), job_id: targetJobId });
      sendResponse({ ok });
      return true;
    }

    case "exclude_domain": {
      settingsReady.then(async () => {
        const host = RTSettings.normalizeDomain(
          msg.hostname || (sender.tab && sender.tab.url) || ""
        );
        if (host && !currentSettings.excludedDomains.includes(host)) {
          const updated = RTSettings.normalizeSettings({
            ...currentSettings,
            excludedDomains: [...currentSettings.excludedDomains, host],
          });
          currentSettings = updated;
          await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: updated });
          if (sender.tab && sender.tab.id != null) {
            sniffedMediaByTab.delete(sender.tab.id);
          }
          pushLog(`Excluded domain from on-page overlay: ${host}`);
        }
        sendResponse({ ok: true, settings: currentSettings });
      });
      return true;
    }

    case "open_options": {
      try {
        chrome.runtime.openOptionsPage();
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
      return true;
    }

    default:
      return false;
  }
});

// Warm up the native bridge when the browser starts or extension installs/updates.
chrome.runtime.onInstalled.addListener(() => ensureNativePort());
chrome.runtime.onStartup.addListener(() => ensureNativePort());
