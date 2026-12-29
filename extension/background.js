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

const STATE_STORAGE_KEY = "retrotubeState";
const PAGE_CACHE_STORAGE_KEY = "retrotubePageCache";
const LOG_STORAGE_KEY = "retrotubeLog";

const MAX_CACHE_ENTRIES = 30;
const MAX_SNIFFED_PER_FRAME = 40;
const MIN_MEDIA_BYTES = 30 * 1024; // Ignore tiny <30KB video/audio responses
const MAX_PENDING_HEADERS = 500;
const PENDING_HEADER_TTL_MS = 60 * 1000;
const MEDIA_PROBE_TIMEOUT_MS = 20 * 1000;
const PUSH_SNIFFED_DEBOUNCE_MS = 150;
const PAGE_CACHE_PERSIST_DEBOUNCE_MS = 250;
const LOG_PERSIST_DEBOUNCE_MS = 300;

const EXTENSION_ONLY_CMDS = new Set([
  "get_state",
  "probe",
  "refresh_page",
  "download_video",
  "download_audio",
  "download_subtitle",
  "probe_playlist",
  "set_playlist_selection",
  "start_playlist",
  "stop_playlist",
  "cancel_job",
  "reconnect",
]);

const CONTENT_SCRIPT_CMDS = new Set([
  "get_frame_media",
  "probe_media",
  "start_media_download",
  "cancel_media_job",
  "exclude_domain",
  "open_options",
]);

const WEB_REQUEST_FILTER = {
  urls: ["<all_urls>"],
  types: ["media", "xmlhttprequest", "other", "sub_frame", "object"],
};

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
  syncWebRequestSniffer();
}

const settingsReady = loadSettings();

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes[SETTINGS_STORAGE_KEY]) {
    currentSettings = RTSettings.normalizeSettings(changes[SETTINGS_STORAGE_KEY].newValue);
    syncWebRequestSniffer();
  }
});

/* ------------------------------------------------------------------ */
/* Utilities                                                           */
/* ------------------------------------------------------------------ */

function uid() {
  return (crypto.randomUUID && crypto.randomUUID()) || String(Date.now() + Math.random());
}

function sanitizeHttpHeaders(headers) {
  if (!headers || typeof headers !== "object") return {};
  const clean = {};
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v !== "string") continue;
    const trimmed = v.trim();
    if (!trimmed || /[\r\n]/.test(trimmed)) continue;
    const lower = k.toLowerCase();
    if (lower === "referer") clean.Referer = trimmed;
    else if (lower === "origin") clean.Origin = trimmed;
    else if (lower === "user-agent") clean["User-Agent"] = trimmed;
  }
  return clean;
}

function getTrustedSenderUrl(sender) {
  const candidates = [
    sender && typeof sender.url === "string" ? sender.url : "",
    sender && sender.tab && typeof sender.tab.url === "string" ? sender.tab.url : "",
  ];
  for (const candidate of candidates) {
    if (RTSettings.isValidHttpUrl(candidate)) return candidate;
  }
  return "";
}

function getUrlOrigin(rawUrl) {
  if (!RTSettings.isValidHttpUrl(rawUrl)) return "";
  try {
    return new URL(rawUrl).origin;
  } catch (_err) {
    return "";
  }
}

function getTrustedSenderOrigins(sender) {
  const origins = new Set();
  if (sender && typeof sender.url === "string") {
    const origin = getUrlOrigin(sender.url);
    if (origin) origins.add(origin);
  }
  if (sender && sender.tab && typeof sender.tab.url === "string") {
    const origin = getUrlOrigin(sender.tab.url);
    if (origin) origins.add(origin);
  }
  return origins;
}

function sanitizeContentScriptHeaders(rawHeaders, sender) {
  const clean = sanitizeHttpHeaders(rawHeaders);
  const trustedOrigins = getTrustedSenderOrigins(sender);
  const out = {};

  if (clean.Referer) {
    const refOrigin = getUrlOrigin(clean.Referer);
    if (refOrigin && trustedOrigins.has(refOrigin)) {
      out.Referer = clean.Referer;
    }
  }
  if (clean.Origin) {
    const origOrigin = getUrlOrigin(clean.Origin);
    if (origOrigin && trustedOrigins.has(origOrigin)) {
      out.Origin = origOrigin;
    }
  }
  if (clean["User-Agent"]) {
    out["User-Agent"] = clean["User-Agent"];
  }
  return out;
}

function redactUrlsInText(text) {
  if (typeof text !== "string" || !text) return "";
  return text.replace(/https?:\/\/[^\s"'<>)\]]+/gi, (rawMatch) => {
    let urlPart = rawMatch;
    let suffix = "";
    while (urlPart.length > 8 && /[.,;:]$/.test(urlPart)) {
      suffix = urlPart.slice(-1) + suffix;
      urlPart = urlPart.slice(0, -1);
    }
    return RTSettings.redactUrlForLog(urlPart) + suffix;
  });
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
  chrome.alarms.create(KEEP_ALIVE_ALARM, { periodInMinutes: 0.5 });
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

async function hasCookiesPermission() {
  if (!chrome.permissions || typeof chrome.permissions.contains !== "function") {
    return !!(chrome.cookies && typeof chrome.cookies.getAll === "function");
  }
  try {
    return await chrome.permissions.contains({ permissions: ["cookies"] });
  } catch (_err) {
    return false;
  }
}

function isCookieDomainAllowed(rawUrl) {
  if (!RTSettings.isValidHttpUrl(rawUrl)) return false;
  const allowlist = currentSettings.cookieAllowedDomains;
  if (!Array.isArray(allowlist) || allowlist.length === 0) return true;
  return RTSettings.isDomainExcluded(rawUrl, allowlist);
}

async function resolveCookiesForUrl(url, refererUrl) {
  if (!currentSettings.sendCookies) return undefined;
  if (!(await hasCookiesPermission())) return undefined;
  if (!chrome.cookies || typeof chrome.cookies.getAll !== "function") return undefined;

  const urlsToQuery = [];
  const seenHosts = new Set();
  for (const candidate of [url, refererUrl]) {
    if (!isCookieDomainAllowed(candidate)) continue;
    try {
      const host = new URL(candidate).hostname.toLowerCase();
      if (host && !seenHosts.has(host)) {
        seenHosts.add(host);
        urlsToQuery.push(candidate);
      }
    } catch (_err) {
      /* ignore malformed candidate */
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
  out.allow_lan = !!currentSettings.allowLanUrls;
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
// `${tabId}:${frameId}` -> timeoutId for debounced sniffed_media pushes
const pushSniffedTimers = new Map();
let webRequestSnifferActive = false;

function clearPushSniffedTimer(tabId, frameId) {
  const key = `${tabId}:${frameId}`;
  const existing = pushSniffedTimers.get(key);
  if (existing) {
    clearTimeout(existing);
    pushSniffedTimers.delete(key);
  }
}

function clearPushSniffedTimersForTab(tabId) {
  const prefix = `${tabId}:`;
  for (const [key, timerId] of pushSniffedTimers.entries()) {
    if (key.startsWith(prefix)) {
      clearTimeout(timerId);
      pushSniffedTimers.delete(key);
    }
  }
}

function clearAllPushSniffedTimers() {
  for (const timerId of pushSniffedTimers.values()) {
    clearTimeout(timerId);
  }
  pushSniffedTimers.clear();
}

function seedTabHostnames() {
  if (!chrome.tabs || typeof chrome.tabs.query !== "function") return;
  chrome.tabs.query({}).then((tabs) => {
    if (!Array.isArray(tabs)) return;
    for (const tab of tabs) {
      if (tab && tab.id != null && tab.url) {
        tabHostnames.set(tab.id, RTSettings.normalizeDomain(tab.url));
      }
    }
  }).catch(() => {});
}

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

function flushSniffedMedia(tabId, frameId) {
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

function pushSniffedMedia(tabId, frameId) {
  if (tabId < 0) return;
  const key = `${tabId}:${frameId}`;
  const existing = pushSniffedTimers.get(key);
  if (existing) {
    clearTimeout(existing);
  }
  const timerId = setTimeout(() => {
    pushSniffedTimers.delete(key);
    flushSniffedMedia(tabId, frameId);
  }, PUSH_SNIFFED_DEBOUNCE_MS);
  pushSniffedTimers.set(key, timerId);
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

// 1. onBeforeRequest: reset subframe maps on navigation and pre-capture clear manifests/subtitles
function onBeforeRequestHandler(details) {
  if (details.tabId < 0) return;
  if (details.type === "sub_frame" && details.frameId > 0) {
    const frames = sniffedMediaByTab.get(details.tabId);
    if (frames) frames.delete(details.frameId);
    clearPushSniffedTimer(details.tabId, details.frameId);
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
}

// 2. onBeforeSendHeaders: capture Referer / Origin / User-Agent per requestId
function onBeforeSendHeadersHandler(details) {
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
}

// 3. onHeadersReceived: classify with Content-Type & Content-Length / Content-Range
function onHeadersReceivedHandler(details) {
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
}

// 4 & 5. onCompleted / onErrorOccurred: release pending request headers
function onRequestCleanupHandler(details) {
  if (details && details.requestId) {
    pendingRequestHeaders.delete(details.requestId);
  }
}

function syncWebRequestSniffer() {
  if (!chrome.webRequest) return;
  const shouldEnable = !!currentSettings.overlayEnabled;

  if (shouldEnable && !webRequestSnifferActive) {
    chrome.webRequest.onBeforeRequest.addListener(onBeforeRequestHandler, WEB_REQUEST_FILTER);

    try {
      chrome.webRequest.onBeforeSendHeaders.addListener(
        onBeforeSendHeadersHandler,
        WEB_REQUEST_FILTER,
        ["requestHeaders", "extraHeaders"]
      );
    } catch (_err) {
      chrome.webRequest.onBeforeSendHeaders.addListener(
        onBeforeSendHeadersHandler,
        WEB_REQUEST_FILTER,
        ["requestHeaders"]
      );
    }

    try {
      chrome.webRequest.onHeadersReceived.addListener(
        onHeadersReceivedHandler,
        WEB_REQUEST_FILTER,
        ["responseHeaders", "extraHeaders"]
      );
    } catch (_err) {
      chrome.webRequest.onHeadersReceived.addListener(
        onHeadersReceivedHandler,
        WEB_REQUEST_FILTER,
        ["responseHeaders"]
      );
    }

    chrome.webRequest.onCompleted.addListener(onRequestCleanupHandler, WEB_REQUEST_FILTER);
    chrome.webRequest.onErrorOccurred.addListener(onRequestCleanupHandler, WEB_REQUEST_FILTER);

    webRequestSnifferActive = true;
    seedTabHostnames();
  } else if (!shouldEnable && webRequestSnifferActive) {
    chrome.webRequest.onBeforeRequest.removeListener(onBeforeRequestHandler);
    chrome.webRequest.onBeforeSendHeaders.removeListener(onBeforeSendHeadersHandler);
    chrome.webRequest.onHeadersReceived.removeListener(onHeadersReceivedHandler);
    chrome.webRequest.onCompleted.removeListener(onRequestCleanupHandler);
    chrome.webRequest.onErrorOccurred.removeListener(onRequestCleanupHandler);

    webRequestSnifferActive = false;
    pendingRequestHeaders.clear();
    clearAllPushSniffedTimers();
    sniffedMediaByTab.clear();
  }
}

syncWebRequestSniffer();

chrome.tabs.onRemoved.addListener((tabId) => {
  sniffedMediaByTab.delete(tabId);
  tabHostnames.delete(tabId);
  clearPushSniffedTimersForTab(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const url = changeInfo.url || (tab && tab.url);
  if (url) {
    tabHostnames.set(tabId, RTSettings.normalizeDomain(url));
  }
  if (changeInfo.status === "loading") {
    sniffedMediaByTab.delete(tabId);
    clearPushSniffedTimersForTab(tabId);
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
  if (!pageCache || typeof pageCache !== "object") {
    pageCache = {};
  }
  const existing = pageCache[cacheKey] || {};
  pageCache[cacheKey] = {
    ...existing,
    [field]: value,
    updatedAt: Date.now(),
  };

  const keys = Object.keys(pageCache);
  if (keys.length > MAX_CACHE_ENTRIES) {
    keys.sort((a, b) => (pageCache[a]?.updatedAt || 0) - (pageCache[b]?.updatedAt || 0));
    const toDrop = keys.length - MAX_CACHE_ENTRIES;
    for (let i = 0; i < toDrop; i++) {
      delete pageCache[keys[i]];
    }
  }
  persistPageCache();
}

/** Lightweight in-memory mirror of retrotubeState in chrome.storage.session. */
let state = {
  connected: false,
  lastError: null,
  currentUrl: null,
  info: null,         // last "info" payload from popup probe
  progress: null,     // last "progress" payload (backward-compat for popup)
  result: null,       // last "finished" payload
  currentJobId: null, // id of the in-flight popup/playlist download job
  activeJobs: {},     // jobId -> { id, url, kind, title, tabId, frameId, mediaId, status, progress, startedAt }

  // Playlist queue state
  playlist: {
    url: null,
    info: null,
    entries: [],
    selectedIndices: [],
    queuePos: -1,
    currentIndex: -1,
    completedIndices: [],
    completedCount: 0,
    cooldownSeconds: 5,
    downloadType: "video",
    downloadOpts: {},
    status: "idle",
  },
};

/** Stored under separate retrotubePageCache key (debounced) to keep hot state writes tiny. */
let pageCache = {};

/** Rolling console-style log stored under separate retrotubeLog key (debounced 300ms). */
let logEntries = [];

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
  const safeLine = redactUrlsInText(String(line ?? ""));
  const stamped = `[${new Date().toLocaleTimeString()}] ${safeLine}`;
  logEntries.push(stamped);
  if (logEntries.length > 200) logEntries.shift();
  persistLog();
}

const PROGRESS_PERSIST_MS = 1000;
let lastProgressPersistAt = 0;
let progressPersistTimer = null;
let pageCachePersistTimer = null;
let logPersistTimer = null;
let stateRestored = false;
let pendingStatePersist = false;
let pendingPageCachePersist = false;
let pendingLogPersist = false;

function persistState() {
  if (!stateRestored) {
    pendingStatePersist = true;
    return;
  }
  if (progressPersistTimer) {
    clearTimeout(progressPersistTimer);
    progressPersistTimer = null;
  }
  lastProgressPersistAt = Date.now();
  chrome.storage.session.set({ [STATE_STORAGE_KEY]: state }).catch(() => {});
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

function persistPageCache() {
  if (!stateRestored) {
    pendingPageCachePersist = true;
    return;
  }
  if (pageCachePersistTimer) {
    clearTimeout(pageCachePersistTimer);
  }
  pageCachePersistTimer = setTimeout(() => {
    pageCachePersistTimer = null;
    chrome.storage.session.set({ [PAGE_CACHE_STORAGE_KEY]: pageCache }).catch(() => {});
  }, PAGE_CACHE_PERSIST_DEBOUNCE_MS);
}

function persistLog() {
  if (!stateRestored) {
    pendingLogPersist = true;
    return;
  }
  if (logPersistTimer) {
    clearTimeout(logPersistTimer);
  }
  logPersistTimer = setTimeout(() => {
    logPersistTimer = null;
    chrome.storage.session.set({ [LOG_STORAGE_KEY]: logEntries }).catch(() => {});
  }, LOG_PERSIST_DEBOUNCE_MS);
}

async function restoreState() {
  try {
    const saved = await chrome.storage.session.get([
      STATE_STORAGE_KEY,
      PAGE_CACHE_STORAGE_KEY,
      LOG_STORAGE_KEY,
    ]);
    if (saved && saved[STATE_STORAGE_KEY]) {
      const {
        pageCache: legacyCache,
        log: legacyLog,
        ...restored
      } = saved[STATE_STORAGE_KEY];
      if (!restored.playlist) {
        restored.playlist = { ...state.playlist };
      } else {
        restored.playlist = {
          ...state.playlist,
          ...restored.playlist,
          selectedIndices: Array.isArray(restored.playlist.selectedIndices)
            ? restored.playlist.selectedIndices
            : [],
          completedIndices: Array.isArray(restored.playlist.completedIndices)
            ? restored.playlist.completedIndices
            : [],
          queuePos: typeof restored.playlist.queuePos === "number"
            ? restored.playlist.queuePos
            : (typeof restored.playlist.currentIndex === "number" ? restored.playlist.currentIndex : -1),
        };
      }
      if (!restored.activeJobs || typeof restored.activeJobs !== "object") {
        restored.activeJobs = {};
      }
      state = {
        ...state,
        ...restored,
        activeJobs: { ...restored.activeJobs, ...state.activeJobs },
      };
      if (!saved[PAGE_CACHE_STORAGE_KEY] && legacyCache && typeof legacyCache === "object") {
        pageCache = { ...legacyCache, ...pageCache };
      }
      if (!saved[LOG_STORAGE_KEY] && Array.isArray(legacyLog) && legacyLog.length) {
        logEntries = [...legacyLog, ...logEntries].slice(-200);
      }
    }
    if (saved && saved[PAGE_CACHE_STORAGE_KEY] && typeof saved[PAGE_CACHE_STORAGE_KEY] === "object") {
      pageCache = { ...saved[PAGE_CACHE_STORAGE_KEY], ...pageCache };
    }
    if (saved && Array.isArray(saved[LOG_STORAGE_KEY]) && saved[LOG_STORAGE_KEY].length) {
      logEntries = [...saved[LOG_STORAGE_KEY], ...logEntries].slice(-200);
    }
    updateKeepAlive();
  } catch (_err) {
    /* storage.session may not be ready yet on very first install */
  } finally {
    stateRestored = true;
    if (pendingStatePersist) {
      pendingStatePersist = false;
      persistState();
    }
    if (pendingPageCachePersist) {
      pendingPageCachePersist = false;
      persistPageCache();
    }
    if (pendingLogPersist) {
      pendingLogPersist = false;
      persistLog();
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
  state.playlist.selectedIndices = [];
  state.playlist.queuePos = -1;
  state.playlist.currentIndex = -1;
  state.playlist.completedIndices = [];
  state.playlist.completedCount = 0;
  state.playlist.status = "idle";
}

function getPlaylistQueue(pl) {
  if (!pl || !Array.isArray(pl.entries) || pl.entries.length === 0) return [];
  if (Array.isArray(pl.selectedIndices) && pl.selectedIndices.length > 0) {
    return RTSettings.normalizePlaylistSelection(pl.selectedIndices, pl.entries.length);
  }
  return RTSettings.normalizePlaylistSelection(null, pl.entries.length);
}

async function advancePlaylistQueue() {
  await settingsReady;
  const pl = state.playlist;
  if (pl.status !== "running") return;

  const queue = getPlaylistQueue(pl);
  const nextQueuePos = (typeof pl.queuePos === "number" ? pl.queuePos : -1) + 1;
  if (nextQueuePos >= queue.length) {
    finishPlaylist();
    return;
  }

  pl.queuePos = nextQueuePos;
  const entryIndex = queue[nextQueuePos];
  pl.currentIndex = entryIndex;
  const entry = pl.entries[entryIndex];
  if (!entry || !RTSettings.isValidHttpUrl(entry.url)) {
    pushLog(`Skipping playlist item [${nextQueuePos + 1}/${queue.length}]: invalid URL`);
    persistState();
    advancePlaylistQueue();
    return;
  }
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

  pushLog(`Playlist [${nextQueuePos + 1}/${queue.length}]: "${entry.title}"`);
  sendToNative(payload);

  broadcast("playlist_progress", {
    currentIndex: pl.currentIndex,
    completedCount: pl.completedCount,
    completedIndices: pl.completedIndices,
    selectedIndices: queue,
    totalCount: queue.length,
    currentTitle: entry.title,
    status: "downloading",
  });
  persistState();
}

function finishPlaylist() {
  const pl = state.playlist;
  const totalCount = getPlaylistQueue(pl).length;
  pushLog(`Playlist done: ${pl.completedCount}/${totalCount} videos downloaded.`);
  broadcast("playlist_finished", {
    completedCount: pl.completedCount,
    totalCount,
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
    persistState();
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
    persistState();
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
  // Strictly derive cookie lookup referer from verified sender.url / sender.tab.url
  const cookies = await resolveCookiesForUrl(candidateUrl, task.trustedReferer);

  const nativeReqId = uid();
  const cacheKey = RTSettings.normalizeCacheUrl(candidateUrl);
  const timeoutTimer = setTimeout(() => {
    const meta = mediaProbes.get(nativeReqId);
    if (!meta) return;
    mediaProbes.delete(nativeReqId);
    if (meta.index + 1 < meta.candidates.length) {
      pushLog(
        `Media probe timed out for ${RTSettings.redactUrlForLog(meta.currentUrl)}; trying fallback (${meta.index + 2}/${meta.candidates.length})...`
      );
      runNextMediaProbeCandidate({
        ...meta,
        timeoutTimer: null,
        index: meta.index + 1,
      });
    } else {
      pushLog(`Media probe timed out: ${RTSettings.redactUrlForLog(meta.currentUrl)}`);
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

  pushLog(`Probing media (${task.index + 1}/${task.candidates.length}): ${RTSettings.redactUrlForLog(candidateUrl)}`);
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
      return;
    }

    const probeMeta = clearProbeInFlight(msg.id);
    const cacheKey = probeMeta ? probeMeta.cacheKey : RTSettings.normalizeCacheUrl(state.currentUrl);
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
      if (
        typeof state.playlist.currentIndex === "number" &&
        state.playlist.currentIndex >= 0 &&
        !state.playlist.completedIndices.includes(state.playlist.currentIndex)
      ) {
        state.playlist.completedIndices.push(state.playlist.currentIndex);
      }
      const queue = getPlaylistQueue(state.playlist);
      state.playlist.currentIndex = -1;
      state.currentJobId = null;
      persistState();
      broadcast("playlist_progress", {
        currentIndex: -1,
        completedCount: state.playlist.completedCount,
        completedIndices: state.playlist.completedIndices,
        selectedIndices: queue,
        totalCount: queue.length,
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
      const totalCount = getPlaylistQueue(state.playlist).length;
      state.playlist.status = "stopped";
      state.currentJobId = null;
      broadcast("playlist_finished", {
        completedCount: state.playlist.completedCount,
        totalCount,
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
          `Media probe failed for ${RTSettings.redactUrlForLog(meta.currentUrl)}; trying fallback (${meta.index + 2}/${meta.candidates.length})...`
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
        const queue = getPlaylistQueue(state.playlist);
        state.playlist.currentIndex = -1;
        state.currentJobId = null;
        persistState();
        broadcast("playlist_progress", {
          currentIndex: -1,
          completedCount: state.playlist.completedCount,
          completedIndices: state.playlist.completedIndices,
          selectedIndices: queue,
          totalCount: queue.length,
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
    }
  } else if (type === "playlist_info") {
    const probeMeta = clearProbeInFlight(msg.id);
    const cacheKey = probeMeta ? probeMeta.cacheKey : RTSettings.normalizeCacheUrl(state.currentUrl);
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
        setPageCacheField(cacheKey, "playlistSelection", null);
      } else {
        setPageCacheField(cacheKey, "playlist", { is_playlist: false });
        setPageCacheField(cacheKey, "playlistSelection", null);
      }
    }
    if (isPlaylist && state.playlist.status !== "running") {
      state.playlist.info = {
        title: msg.title,
        uploader: msg.uploader,
        video_count: msg.entry_count || msg.video_count,
      };
      state.playlist.entries = msg.entries || [];
      state.playlist.selectedIndices = [];
      state.playlist.completedIndices = [];
      state.playlist.queuePos = -1;
      state.playlist.currentIndex = -1;
      state.playlist.url = probeMeta ? probeMeta.url : state.currentUrl;
      pushLog(`Got playlist info: "${msg.title || "untitled"}" — ${state.playlist.entries.length} videos`);
    }
    broadcast("playlist_info", { ...msg, _cacheKey: cacheKey });
  } else if (type === "log") {
    pushLog(msg.message);
    return;
  } else {
    pushLog(`Unrecognized message from bridge: ${JSON.stringify(msg)}`);
    return;
  }
  persistState();
}

async function startProbeForUrl(url, reqId, kind, force = false) {
  await settingsReady;
  if (!RTSettings.isValidHttpUrl(url)) return false;
  const cacheKey = RTSettings.normalizeCacheUrl(url);
  if (!cacheKey) return false;
  const existingInFlight = inFlightByKey.get(cacheKey);
  if (!force && existingInFlight && existingInFlight[kind]) {
    return true;
  }
  const action = kind === "playlist" ? "probe_playlist" : "probe";
  markProbeInFlight(reqId, cacheKey, url, kind);
  pushLog(
    kind === "playlist"
      ? `Probing playlist: ${RTSettings.redactUrlForLog(url)}`
      : `Probing: ${RTSettings.redactUrlForLog(url)}`
  );

  const cookies = kind === "info" ? await resolveCookiesForUrl(url) : undefined;
  const payload = kind === "info"
    ? applySettingsToPayload({ action, id: reqId, url }, { cookies })
    : { action, id: reqId, url, allow_lan: !!currentSettings.allowLanUrls };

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
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (!msg || typeof msg.cmd !== "string") return false;

  if (EXTENSION_ONLY_CMDS.has(msg.cmd)) {
    if (sender.tab) {
      sendResponse({ ok: false, error: "Unauthorized sender." });
      return false;
    }
  } else if (CONTENT_SCRIPT_CMDS.has(msg.cmd)) {
    if (!sender.tab || sender.tab.id == null) {
      sendResponse({ ok: false, error: "Unauthorized sender." });
      return false;
    }
  } else {
    return false;
  }

  switch (msg.cmd) {
    case "get_state": {
      Promise.all([stateReady, settingsReady]).then(() => {
        const cacheKey = typeof msg.url === "string" && msg.url ? RTSettings.normalizeCacheUrl(msg.url) : "";
        const cachedPage = cacheKey && pageCache ? (pageCache[cacheKey] || null) : null;
        sendResponse({
          ...state,
          log: logEntries,
          pageCache,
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
      if (!RTSettings.isValidHttpUrl(msg.url)) {
        sendResponse({ ok: false, error: "Invalid URL." });
        return false;
      }
      Promise.all([stateReady, settingsReady]).then(async () => {
        state.currentUrl = msg.url;
        state.result = null;
        persistState();
        const ok = await startProbeForUrl(msg.url, msg.id || uid(), "info", !!msg.force);
        sendResponse({ ok });
      });
      return true;
    }

    case "refresh_page": {
      if (!RTSettings.isValidHttpUrl(msg.url)) {
        sendResponse({ ok: false, error: "Invalid URL." });
        return false;
      }
      Promise.all([stateReady, settingsReady]).then(async () => {
        if (state.currentJobId || state.playlist.status === "running") {
          sendResponse({ ok: false, reason: "download_active" });
          return;
        }
        const cacheKey = RTSettings.normalizeCacheUrl(msg.url);
        if (cacheKey && pageCache && Object.prototype.hasOwnProperty.call(pageCache, cacheKey)) {
          delete pageCache[cacheKey];
          persistPageCache();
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
        state.playlist.selectedIndices = [];
        state.playlist.completedIndices = [];
        state.playlist.queuePos = -1;
        state.playlist.currentIndex = -1;
        state.playlist.url = null;
        persistState();

        const okInfo = await startProbeForUrl(msg.url, uid(), "info", true);
        const okPlaylist = await startProbeForUrl(msg.url, uid(), "playlist", true);
        sendResponse({ ok: okInfo && okPlaylist, cacheKey });
      });
      return true;
    }

    case "download_video": {
      if (!RTSettings.isValidHttpUrl(msg.url)) {
        sendResponse({ ok: false, error: "Invalid URL." });
        return false;
      }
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

        pushLog(`Requesting video download @ ${payload.height_label} (${videoFormat.toUpperCase()}): ${RTSettings.redactUrlForLog(msg.url)}`);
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
      if (!RTSettings.isValidHttpUrl(msg.url)) {
        sendResponse({ ok: false, error: "Invalid URL." });
        return false;
      }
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

        pushLog(`Requesting audio download (${format}, ${quality}): ${RTSettings.redactUrlForLog(msg.url)}`);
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
      if (!RTSettings.isValidHttpUrl(msg.url)) {
        sendResponse({ ok: false, error: "Invalid URL." });
        return false;
      }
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

        pushLog(`Requesting subtitles (${msg.lang}, ${subFormat}${msg.auto ? ", auto-generated" : ""}): ${RTSettings.redactUrlForLog(msg.url)}`);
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
      if (!RTSettings.isValidHttpUrl(msg.url)) {
        sendResponse({ ok: false, error: "Invalid URL." });
        return false;
      }
      Promise.all([stateReady, settingsReady]).then(async () => {
        state.currentUrl = msg.url;
        persistState();
        const ok = await startProbeForUrl(msg.url, msg.id || uid(), "playlist", !!msg.force);
        sendResponse({ ok });
      });
      return true;
    }

    case "set_playlist_selection": {
      if (msg.url != null && !RTSettings.isValidHttpUrl(msg.url)) {
        sendResponse({ ok: false, error: "Invalid URL." });
        return false;
      }
      Promise.all([stateReady, settingsReady]).then(() => {
        const cacheKey = msg.url
          ? RTSettings.normalizeCacheUrl(msg.url)
          : RTSettings.normalizeCacheUrl(state.currentUrl);
        const cachedPl = cacheKey && pageCache && pageCache[cacheKey]?.playlist;
        if (!cacheKey || !cachedPl || !cachedPl.is_playlist || !Array.isArray(cachedPl.entries)) {
          sendResponse({ ok: false });
          return;
        }
        const total = cachedPl.entries.length;
        const normalized = msg.selectedIndices === null || msg.selectedIndices === undefined
          ? null
          : RTSettings.normalizePlaylistSelection(msg.selectedIndices, total);
        const toStore = normalized && normalized.length === total ? null : normalized;
        setPageCacheField(cacheKey, "playlistSelection", toStore);
        sendResponse({ ok: true });
      });
      return true;
    }

    case "start_playlist": {
      if (msg.url != null && !RTSettings.isValidHttpUrl(msg.url)) {
        sendResponse({ ok: false, error: "Invalid URL." });
        return false;
      }
      Promise.all([stateReady, settingsReady]).then(() => {
        const cacheKey = msg.url
          ? RTSettings.normalizeCacheUrl(msg.url)
          : RTSettings.normalizeCacheUrl(state.currentUrl);
        const cachedPl = cacheKey && pageCache && pageCache[cacheKey]?.playlist;
        if (cachedPl && cachedPl.is_playlist && Array.isArray(cachedPl.entries) && cachedPl.entries.length > 0) {
          state.playlist.url = msg.url || state.currentUrl;
          state.playlist.info = cachedPl.info || null;
          state.playlist.entries = cachedPl.entries;
        }

        const totalEntries = Array.isArray(state.playlist.entries) ? state.playlist.entries.length : 0;
        if (totalEntries === 0) {
          sendResponse({ ok: false, error: "No playlist entries available." });
          return;
        }

        const selectedIndices = Array.isArray(msg.selectedIndices)
          ? RTSettings.normalizePlaylistSelection(msg.selectedIndices, totalEntries)
          : RTSettings.normalizePlaylistSelection(null, totalEntries);

        if (selectedIndices.length === 0) {
          sendResponse({ ok: false, error: "Select at least one video to download." });
          return;
        }

        if (cacheKey && cachedPl && cachedPl.is_playlist) {
          setPageCacheField(
            cacheKey,
            "playlistSelection",
            selectedIndices.length === totalEntries ? null : selectedIndices
          );
        }

        state.playlist.status = "running";
        state.playlist.selectedIndices = selectedIndices;
        state.playlist.queuePos = -1;
        state.playlist.currentIndex = -1;
        state.playlist.completedIndices = [];
        state.playlist.completedCount = 0;
        state.playlist.downloadType = msg.downloadType || "video";
        state.playlist.downloadOpts = msg.downloadOpts || {};
        state.playlist.cooldownSeconds = msg.cooldownSeconds != null ? msg.cooldownSeconds : 5;
        pushLog(
          `Starting playlist download (${selectedIndices.length}/${totalEntries} videos, cooldown ${state.playlist.cooldownSeconds}s)`
        );
        advancePlaylistQueue();
        sendResponse({ ok: true });
      });
      return true;
    }

    case "stop_playlist": {
      const totalCount = getPlaylistQueue(state.playlist).length;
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
        totalCount,
        status: "stopped",
      });
      resetPlaylistState();
      updateKeepAlive();
      persistState();
      sendResponse({ ok: true });
      return true;
    }

    case "cancel_job": {
      const targetJobId = typeof msg.jobId === "string" ? msg.jobId : "";
      if (!targetJobId) {
        sendResponse({ ok: false });
        return false;
      }
      if (state.activeJobs && state.activeJobs[targetJobId]) {
        state.activeJobs[targetJobId].status = "stopping";
        persistState();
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
        const tabId = sender.tab.id;
        const frameId = sender.frameId ?? 0;
        if (sender.tab.url) {
          tabHostnames.set(tabId, RTSettings.normalizeDomain(sender.tab.url));
        }
        const streams = getFrameStreams(tabId, frameId);
        const activeJobs = getFrameActiveJobs(tabId, frameId);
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
        const tabId = sender.tab.id;
        const frameId = sender.frameId ?? 0;
        const clientId = msg.id || uid();
        const trustedReferer = getTrustedSenderUrl(sender);
        const safeClientHeaders = sanitizeContentScriptHeaders(msg.httpHeaders, sender);

        const candidates = [];
        const seen = new Set();
        const rawList = [
          msg.url,
          ...(Array.isArray(msg.fallbackUrls) ? msg.fallbackUrls : []),
        ];
        for (const item of rawList) {
          if (typeof item === "string") {
            const trimmed = item.trim();
            if (RTSettings.isValidHttpUrl(trimmed) && !seen.has(trimmed)) {
              seen.add(trimmed);
              candidates.push(trimmed);
            }
          }
        }

        if (candidates.length === 0) {
          sendMediaProbeResult(tabId, frameId, {
            id: clientId,
            url: typeof msg.url === "string" ? msg.url : "",
            ok: false,
            error: "No valid http(s) media URL to probe.",
          });
          sendResponse({ ok: false });
          return;
        }

        // Return cached probe result for primary candidate unless force === true
        if (!msg.force) {
          const primaryKey = RTSettings.normalizeCacheUrl(candidates[0]);
          const cachedInfo = primaryKey && pageCache && pageCache[primaryKey]?.info;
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
          httpHeaders: safeClientHeaders,
          trustedReferer,
          titleHint: msg.titleHint || "",
        });
        sendResponse({ ok });
      });
      return true;
    }

    case "start_media_download": {
      const jobId = msg.id || uid();
      if (!RTSettings.isValidHttpUrl(msg.url)) {
        sendResponse({ ok: false, jobId, error: "Invalid download URL." });
        return false;
      }
      Promise.all([stateReady, settingsReady]).then(async () => {
        const tabId = sender.tab.id;
        const frameId = sender.frameId ?? 0;
        const downloadKind = msg.downloadKind || "video";
        const trustedReferer = getTrustedSenderUrl(sender);
        const safeClientHeaders = sanitizeContentScriptHeaders(msg.httpHeaders, sender);

        const sniffedHeaders = findSniffedHeaders(tabId, frameId, msg.url);
        const mergedHeaders = {
          ...safeClientHeaders,
          ...sanitizeHttpHeaders(sniffedHeaders),
        };
        // Strictly derive cookie lookup referer from verified sender.url / sender.tab.url
        const cookies = await resolveCookiesForUrl(msg.url, trustedReferer);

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

        pushLog(`On-page ${downloadKind} download (${jobId.slice(0, 8)}): ${RTSettings.redactUrlForLog(msg.url)}`);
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
      const targetJobId = typeof msg.jobId === "string" ? msg.jobId : "";
      if (!targetJobId) {
        sendResponse({ ok: false });
        return false;
      }
      stateReady.then(() => {
        const job = state.activeJobs && state.activeJobs[targetJobId];
        const senderTabId = sender.tab.id;
        const senderFrameId = sender.frameId ?? 0;
        if (!job || job.tabId !== senderTabId || (job.frameId ?? 0) !== senderFrameId) {
          sendResponse({ ok: false, error: "Unauthorized or unknown job." });
          return;
        }
        job.status = "stopping";
        persistState();
        pushLog(`Stopping on-page job ${targetJobId}...`);
        const ok = sendToNative({ action: "cancel_job", id: uid(), job_id: targetJobId });
        sendResponse({ ok });
      });
      return true;
    }

    case "exclude_domain": {
      settingsReady.then(async () => {
        // Strictly derive hostname from sender.tab.url (never trust msg.hostname)
        const host = RTSettings.normalizeDomain(sender.tab.url || "");
        if (!host) {
          sendResponse({ ok: false, error: "Invalid tab URL." });
          return;
        }
        if (!currentSettings.excludedDomains.includes(host)) {
          const updated = RTSettings.normalizeSettings({
            ...currentSettings,
            excludedDomains: [...currentSettings.excludedDomains, host],
          });
          currentSettings = updated;
          await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: updated });
          sniffedMediaByTab.delete(sender.tab.id);
          clearPushSniffedTimersForTab(sender.tab.id);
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
