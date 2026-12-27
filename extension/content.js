/**
 * content.js
 * ---------------------------------------------------------------------
 * On-page media detection & retro Shadow DOM overlay for RetroTube
 * Downloader (ISOLATED world, document_idle, all_frames: true).
 *
 * Responsibilities:
 *   1. Sync live settings & theme from chrome.storage.local (complete
 *      teardown when disabled or domain is excluded).
 *   2. Hybrid media discovery:
 *      - Visible DOM <video> / <audio> elements (capture-phase playback
 *        listeners + initial scan + <track> subtitle extraction).
 *      - Hidden/tiny audio & detached JS Audio (from content_main_hook.js)
 *        & sniffed audio streams routed to the bottom-right Headless
 *        Audio Dock.
 *      - Network-sniffed HLS/DASH/direct/subtitle streams from background.js.
 *   3. Shadow DOM 8-bit retro UI (Arcade Cabinet Dark / Handheld LCD Light):
 *      - Floating icon anchored inside each playing/paused media rect.
 *      - 3-Tab Dropdown (VIDEO | AUDIO | SUBS) with lazy yt-dlp probing
 *        and optional stream switcher.
 *      - Multi-job stacked Mini Progress Bar Popup anchored above media
 *        with segmented 8-bit bar, speed, ETA, and Stop button.
 * ---------------------------------------------------------------------
 */
(function () {
  "use strict";

  if (window.__retrotubeContentLoaded) return;
  window.__retrotubeContentLoaded = true;

  // Skip extension internal pages
  if (
    location.protocol === "chrome-extension:" ||
    location.protocol === "chrome:" ||
    location.protocol === "edge:"
  ) {
    return;
  }

  /* ---------------------------------------------------------------- */
  /* Shared settings helpers (guaranteed by settings.js)               */
  /* ---------------------------------------------------------------- */
  const FALLBACK_SETTINGS = {
    overlayEnabled: true,
    headlessAudioDock: true,
    iconPosition: "top-right",
    visibilityMode: "playing",
    excludedDomains: [],
    sendCookies: false,
    defaultVideoFormat: "mp4",
    defaultVideoQuality: "best",
    defaultAudioFormat: "mp3",
    defaultAudioQuality: "best",
    defaultSubFormat: "srt",
    downloadDir: "",
    concurrentFragments: 8,
    theme: "system",
  };

  const RTS = globalThis.RetroTubeSettings || {
    DEFAULT_SETTINGS: FALLBACK_SETTINGS,
    normalizeSettings: (raw) => ({ ...FALLBACK_SETTINGS, ...(raw || {}) }),
    normalizeDomain: (d) => String(d || "").trim().toLowerCase(),
    isDomainExcluded: () => false,
    classifyMediaUrl: () => null,
    isKnownExtractorHost: () => false,
    isFeedOrCollectionUrl: () => false,
  };

  const HEADLESS_ID = "__headless__";
  const DETACHED_EVENT_NAME = "retrotube:detached_media";
  const MAX_HEADLESS_SOURCES = 16;
  const MAX_PROBE_CACHE = 50;
  const PROBE_CACHE_TTL_MS = 10 * 60 * 1000;
  const ICON_URL = chrome.runtime.getURL("icons/icon48.png");
  const FONT_URL = chrome.runtime.getURL("fonts/PressStart2P-Regular.ttf");
  const UI_FONT_URL = chrome.runtime.getURL("fonts/SpaceGrotesk-Variable.woff2");

  const VIDEO_FORMATS = [
    { value: "mp4", label: "MP4" },
    { value: "mkv", label: "MKV" },
    { value: "webm", label: "WEBM" },
  ];
  const AUDIO_FORMATS = [
    { value: "mp3", label: "MP3" },
    { value: "m4a", label: "M4A" },
    { value: "opus", label: "OPUS" },
    { value: "wav", label: "WAV" },
  ];
  const AUDIO_QUALITIES = [
    { value: "best", label: "Best" },
    { value: "320", label: "320k" },
    { value: "256", label: "256k" },
    { value: "192", label: "192k" },
    { value: "128", label: "128k" },
    { value: "96", label: "96k" },
    { value: "64", label: "64k" },
  ];
  const SUB_FORMATS = [
    { value: "srt", label: "SRT" },
    { value: "vtt", label: "VTT" },
    { value: "ass", label: "ASS" },
  ];

  const LANG_MAP = {
    en: "English", es: "Spanish", fr: "French", de: "German",
    it: "Italian", pt: "Portuguese", ru: "Russian", ja: "Japanese",
    ko: "Korean", zh: "Chinese", ar: "Arabic", hi: "Hindi",
    nl: "Dutch", pl: "Polish", tr: "Turkish", vi: "Vietnamese",
    id: "Indonesian", th: "Thai", sv: "Swedish", uk: "Ukrainian",
    und: "Unknown",
  };

  /* ---------------------------------------------------------------- */
  /* State                                                             */
  /* ---------------------------------------------------------------- */
  let settings = RTS.normalizeSettings(null);
  let storedTheme = null; // "dark" | "light" | null
  let isActive = false;
  let discoveryListenersAttached = false;
  let uiMounted = false;
  let heavyListenersAttached = false;
  let frameMediaHydrated = false;

  // Shadow DOM refs
  let fontStyleEl = null;
  let hostEl = null;
  let shadowRoot = null;
  let uiRoot = null;
  let iconsLayer = null;
  let dockLayer = null;
  let progressLayer = null;
  let dropdownLayer = null;

  // Headless audio dock button ref
  let dockBtn = null;

  // Media tracking
  let nextMediaSeq = 1;
  const elementToId = new WeakMap();
  const hiddenElementToKey = new WeakMap();
  const trackedMedia = new Map();     // mediaId -> MediaEntry
  const headlessSources = new Map();  // sourceId -> HeadlessSource
  let sniffedStreams = [];             // latest sniffed streams from background.js

  // Probes & jobs
  const probeCache = new Map();       // url -> { ok, info, error, resolvedUrl, at }
  const pendingProbes = new Map();    // reqId -> { mediaId, url }
  const activeJobs = new Map();       // jobId -> JobState
  const progressStacks = new Map();   // mediaId -> HTMLElement (stack container)

  // Active dropdown state
  let openDropdown = null;            // { mediaId, tab, el, refs }

  // Observers & timers
  let resizeObserver = null;
  let intersectionObserver = null;
  let repositionRaf = 0;
  let cleanupTimer = null;
  let lastPointerX = -9999;
  let lastPointerY = -9999;
  let lastPageHref = location.href;
  let colorSchemeMedia = null;

  /* ---------------------------------------------------------------- */
  /* Utilities                                                         */
  /* ---------------------------------------------------------------- */
  function uid() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    return "rt_" + Date.now() + "_" + Math.random().toString(36).slice(2, 10);
  }

  function getEffectiveHostname() {
    if (location.hostname) return location.hostname.toLowerCase();
    try {
      if (document.referrer) {
        return new URL(document.referrer).hostname.toLowerCase();
      }
    } catch (_) {}
    try {
      if (window.top && window.top.location && window.top.location.hostname) {
        return window.top.location.hostname.toLowerCase();
      }
    } catch (_) {}
    return "";
  }

  function resolveTheme() {
    if (settings.theme === "light") return "light";
    if (settings.theme === "dark") return "dark";
    if (storedTheme === "light" || storedTheme === "dark") return storedTheme;
    if (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches) {
      return "light";
    }
    return "dark";
  }

  function shouldOverlayBeActive() {
    if (!settings.overlayEnabled) return false;
    const host = getEffectiveHostname();
    if (host && RTS.isDomainExcluded(host, settings.excludedDomains)) {
      return false;
    }
    return true;
  }

  function isHttpUrl(url) {
    return typeof url === "string" && /^https?:\/\//i.test(url.trim());
  }

  function toAbsoluteHttpUrl(raw) {
    if (!raw || typeof raw !== "string") return "";
    const trimmed = raw.trim();
    if (!trimmed || /^(blob:|data:|javascript:|mediasource:)/i.test(trimmed)) return "";
    try {
      const u = new URL(trimmed, location.href);
      return /^https?:$/i.test(u.protocol) ? u.href : "";
    } catch (_) {
      return "";
    }
  }

  function getDefaultHeaders() {
    return {
      Referer: location.href,
      Origin: location.origin && location.origin !== "null" ? location.origin : "",
      "User-Agent": navigator.userAgent,
    };
  }

  function cleanTitleHint(raw) {
    let t = String(raw || "").trim();
    // Strip leading unread/notification badges like "(3) Video Title"
    t = t.replace(/^\(\d+\)\s+/, "").trim();
    if (t.length > 140) t = t.slice(0, 140).trim();
    return t;
  }

  function getMediaTitleHint(el) {
    if (el) {
      const attrs = [el.getAttribute("title"), el.getAttribute("aria-label")];
      for (const candidate of attrs) {
        const cleaned = cleanTitleHint(candidate);
        if (
          cleaned &&
          cleaned.length >= 4 &&
          !/^(video|audio|player|video player|media player|play|pause)$/i.test(cleaned)
        ) {
          return cleaned;
        }
      }
    }
    return cleanTitleHint(document.title) || getEffectiveHostname() || "RetroTube Media";
  }

  function formatEta(seconds) {
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "";
    const total = Math.round(seconds);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m ${String(s).padStart(2, "0")}s`;
    if (m > 0) return `${m}m ${String(s).padStart(2, "0")}s`;
    return `${s}s`;
  }

  function basenameFromPath(filepath) {
    if (!filepath || typeof filepath !== "string") return "Saved";
    const parts = filepath.replace(/\\/g, "/").split("/");
    return parts[parts.length - 1] || filepath;
  }

  function shortUrlLabel(url, kind) {
    if (!url) return kind ? kind.toUpperCase() : "Stream";
    try {
      const u = new URL(url);
      const segs = u.pathname.split("/").filter(Boolean);
      const last = segs[segs.length - 1] || u.hostname;
      const trimmed = last.length > 28 ? last.slice(0, 25) + "..." : last;
      const prefix = kind ? `[${kind.toUpperCase()}] ` : "";
      return `${prefix}${trimmed}`;
    } catch (_) {
      return url.slice(0, 32);
    }
  }

  function guessLangFromUrl(url) {
    if (!url) return "und";
    try {
      const u = new URL(url);
      const qp = u.searchParams.get("lang") || u.searchParams.get("tlang") || u.searchParams.get("language");
      if (qp && /^[a-z]{2,3}(-[a-z0-9]{2,4})?$/i.test(qp)) return qp.toLowerCase();
      const fname = u.pathname.split("/").pop() || "";
      const match = fname.match(/[._-]([a-z]{2,3}(?:-[A-Za-z]{2,4})?)\.(?:vtt|srt|ass|ssa|ttml|dfxp)$/i);
      if (match) return match[1].toLowerCase();
    } catch (_) {}
    return "und";
  }

  function formatLangName(code) {
    if (!code) return "Unknown";
    const base = String(code).toLowerCase().split(/[-_]/)[0];
    return LANG_MAP[base] ? `${LANG_MAP[base]} (${code})` : code;
  }

  function normalizeStreamRecord(s) {
    if (!s || typeof s !== "object" || !s.url) return null;
    const kind = s.kind || s.type || RTS.classifyMediaUrl(s.url, s.contentType || "") || "video";
    return {
      url: s.url,
      kind,
      contentType: s.contentType || "",
      contentLength: Number(s.contentLength) || 0,
      httpHeaders: s.httpHeaders || s.headers || null,
      timestamp: s.timestamp || s.updatedAt || 0,
    };
  }

  function getNormalizedStreams() {
    const out = [];
    const seen = new Set();
    for (const raw of sniffedStreams) {
      const norm = normalizeStreamRecord(raw);
      if (!norm || !isHttpUrl(norm.url) || seen.has(norm.url)) continue;
      seen.add(norm.url);
      out.push(norm);
    }
    return out;
  }

  function streamKindPriority(kind, preferAudio) {
    if (preferAudio) {
      // Full HLS/DASH manifests (e.g. SoundCloud/Mixcloud .m3u8) carry the complete
      // track, so prioritize them ahead of standalone/partial audio URLs.
      if (kind === "hls") return 0;
      if (kind === "dash") return 1;
      if (kind === "audio") return 2;
      if (kind === "video") return 3;
      return 9;
    }
    if (kind === "hls") return 0;
    if (kind === "dash") return 1;
    if (kind === "video") return 2;
    if (kind === "audio") return 3;
    return 9;
  }

  function sendRuntimeMessage(payload) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(payload, (resp) => {
          if (chrome.runtime.lastError) {
            resolve(null);
            return;
          }
          resolve(resp || null);
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  /* ---------------------------------------------------------------- */
  /* Shadow DOM CSS (Neo-Retro Arcade Dark & Retro Console Light)      */
  /* ---------------------------------------------------------------- */
  function buildShadowCss() {
    return `
      *, *::before, *::after {
        box-sizing: border-box;
      }

      .rt-root {
        --font-ui: "RetroTubeUI", "Space Grotesk", "Segoe UI Variable", "Segoe UI", system-ui, -apple-system, sans-serif;
        --font-pixel: "RetroTubePixel", "Press Start 2P", ui-monospace, monospace;
        --ease: cubic-bezier(0.22, 1, 0.36, 1);

        /* Elevated Neo-Retro Arcade (Dark) */
        --bg-deep: #090b16;
        --bg-chassis: #121528;
        --bg-surface: #181d36;
        --bg-surface-hover: #20274a;
        --bg-well: #0d1020;
        --border: #2a3359;
        --border-strong: #414f85;
        --ink: #f2f5ff;
        --ink-muted: #9ba6d1;
        --accent-cyan: #22e6ff;
        --accent-cyan-soft: rgba(34, 230, 255, 0.14);
        --accent-cyan-glow: rgba(34, 230, 255, 0.35);
        --accent-magenta: #ff3b7f;
        --accent-magenta-hover: #ff528e;
        --accent-magenta-deep: #b81952;
        --accent-magenta-glow: rgba(255, 59, 127, 0.35);
        --accent-amber: #ffb830;
        --ok: #22e6ff;
        --danger: #ff5668;
        --danger-soft: rgba(255, 86, 104, 0.14);
        --shell-shadow: 0 0 0 1px var(--border), 0 14px 36px rgba(0, 0, 0, 0.65);

        font-family: var(--font-ui);
        font-size: 12.5px;
        line-height: 1.45;
        color: var(--ink);
        text-align: left;
        direction: ltr;
        letter-spacing: normal;
        font-weight: 400;
        -webkit-font-smoothing: antialiased;
        pointer-events: none;
      }

      .rt-root.light-theme {
        /* Retro Console Light (Famicom / Pearl Edition) */
        --bg-deep: #e3dfd4;
        --bg-chassis: #f5f2ea;
        --bg-surface: #ffffff;
        --bg-surface-hover: #faf8f2;
        --bg-well: #eae5d9;
        --border: #cfc8b8;
        --border-strong: #b0a896;
        --ink: #171a29;
        --ink-muted: #525973;
        --accent-cyan: #007c92;
        --accent-cyan-soft: rgba(0, 124, 146, 0.11);
        --accent-cyan-glow: rgba(0, 124, 146, 0.24);
        --accent-magenta: #d92d62;
        --accent-magenta-hover: #e63a6f;
        --accent-magenta-deep: #9c1641;
        --accent-magenta-glow: rgba(217, 45, 98, 0.28);
        --accent-amber: #b36b00;
        --ok: #00856f;
        --danger: #c92a3e;
        --danger-soft: rgba(201, 42, 62, 0.11);
        --shell-shadow: 0 0 0 1px var(--border), 0 10px 26px rgba(23, 26, 41, 0.18);
      }

      .rt-hidden {
        display: none !important;
      }

      button, select {
        font-family: inherit;
        font-size: inherit;
        margin: 0;
      }

      /* Floating CRT Badge Button (32x32px) */
      .rt-float-btn {
        position: fixed;
        width: 32px;
        height: 32px;
        padding: 4px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        background: color-mix(in srgb, var(--bg-chassis) 90%, transparent);
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        border: 1.5px solid var(--border-strong);
        border-radius: 9px;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.42);
        cursor: pointer;
        opacity: 0.65;
        transition: opacity 150ms var(--ease), transform 130ms var(--ease), border-color 150ms var(--ease), box-shadow 150ms var(--ease);
        pointer-events: auto;
        z-index: 10;
        user-select: none;
      }
      .rt-float-btn:hover,
      .rt-float-btn.rt-open {
        opacity: 1;
        border-color: var(--accent-cyan);
        box-shadow: 0 0 14px var(--accent-cyan-glow), 0 6px 18px rgba(0, 0, 0, 0.55);
        transform: translateY(-1px);
      }
      .rt-float-btn:active {
        transform: translateY(0px);
      }
      .rt-float-btn img {
        width: 22px;
        height: 22px;
        display: block;
        border-radius: 4px;
        pointer-events: none;
      }

      /* Headless Audio Dock Pill (bottom-right) */
      .rt-dock-btn {
        position: fixed;
        right: 16px;
        bottom: 16px;
        height: 36px;
        padding: 0 11px 0 7px;
        gap: 7px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        background: color-mix(in srgb, var(--bg-chassis) 94%, transparent);
        backdrop-filter: blur(10px);
        -webkit-backdrop-filter: blur(10px);
        color: var(--ink);
        border: 1.5px solid var(--border-strong);
        border-radius: 999px;
        box-shadow: var(--shell-shadow);
        cursor: pointer;
        opacity: 0.82;
        transition: opacity 150ms var(--ease), border-color 150ms var(--ease), box-shadow 150ms var(--ease), transform 130ms var(--ease);
        pointer-events: auto;
        z-index: 12;
        user-select: none;
      }
      .rt-dock-btn:hover,
      .rt-dock-btn.rt-open {
        opacity: 1;
        border-color: var(--accent-cyan);
        box-shadow: 0 0 14px var(--accent-cyan-glow), var(--shell-shadow);
        transform: translateY(-1px);
      }
      .rt-dock-btn img {
        width: 22px;
        height: 22px;
        border-radius: 5px;
        display: block;
      }
      .rt-dock-label {
        font-size: 11.5px;
        font-weight: 700;
        letter-spacing: 0.02em;
        color: var(--ink);
      }
      .rt-dock-led {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: var(--ink-muted);
      }
      .rt-dock-btn.rt-playing .rt-dock-led {
        background: var(--accent-magenta);
        box-shadow: 0 0 8px var(--accent-magenta);
        animation: rt-pulse 1.2s ease-in-out infinite;
      }
      @keyframes rt-pulse {
        0%, 100% { opacity: 1; transform: scale(1); }
        50% { opacity: 0.45; transform: scale(0.85); }
      }

      /* 3-Tab Neo-Retro Overlay Dropdown */
      .rt-dropdown {
        position: fixed;
        width: 304px;
        max-width: calc(100vw - 16px);
        max-height: calc(100vh - 16px);
        overflow-y: auto;
        background: var(--bg-chassis);
        border: 1.5px solid var(--accent-cyan);
        border-radius: 13px;
        box-shadow: 0 0 18px var(--accent-cyan-glow), var(--shell-shadow);
        padding: 12px;
        pointer-events: auto;
        z-index: 30;
        color: var(--ink);
      }

      .rt-dd-inner {
        display: flex;
        flex-direction: column;
        gap: 10px;
      }

      .rt-dd-header {
        display: flex;
        align-items: center;
        gap: 8px;
        padding-bottom: 9px;
        border-bottom: 1px solid var(--border);
      }
      .rt-dd-icon {
        width: 24px;
        height: 24px;
        border-radius: 6px;
        flex: none;
      }
      .rt-dd-title-wrap {
        flex: 1;
        min-width: 0;
      }
      .rt-dd-title {
        font-size: 12.5px;
        font-weight: 700;
        color: var(--ink);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .rt-dd-status {
        font-size: 11px;
        font-weight: 600;
        color: var(--ink-muted);
        margin-top: 1px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .rt-dd-status.rt-ok { color: var(--accent-cyan); }
      .rt-dd-status.rt-err { color: var(--danger); }

      .rt-icon-btn {
        width: 26px;
        height: 26px;
        flex: none;
        padding: 0;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        background: var(--bg-surface);
        color: var(--ink-muted);
        border: 1px solid var(--border);
        border-radius: 7px;
        cursor: pointer;
        font-size: 14px;
        line-height: 1;
        transition: color 140ms var(--ease), border-color 140ms var(--ease), background-color 140ms var(--ease);
      }
      .rt-icon-btn:hover:not(:disabled) {
        color: var(--accent-cyan);
        border-color: var(--accent-cyan);
        background: var(--bg-surface-hover);
      }
      .rt-icon-btn:disabled {
        opacity: 0.4;
        cursor: not-allowed;
      }
      .rt-spin-glyph { display: inline-block; }
      .rt-icon-btn.rt-spinning .rt-spin-glyph {
        animation: rt-spin 0.8s linear infinite;
      }
      @keyframes rt-spin {
        from { transform: rotate(0deg); }
        to { transform: rotate(360deg); }
      }

      /* Stream Switcher */
      .rt-stream-wrap {
        display: flex;
        flex-direction: column;
        gap: 5px;
      }

      /* Connected Segmented Tabs */
      .rt-tabs {
        display: grid;
        grid-template-columns: 1fr 1fr 1fr;
        gap: 3px;
        padding: 3px;
        background: var(--bg-well);
        border: 1px solid var(--border);
        border-radius: 8px;
      }
      .rt-tab-btn {
        font-size: 11.5px;
        font-weight: 700;
        padding: 6px 4px;
        background: transparent;
        color: var(--ink-muted);
        border: 1px solid transparent;
        border-radius: 6px;
        cursor: pointer;
        text-align: center;
        transition: color 140ms var(--ease), background-color 140ms var(--ease), border-color 140ms var(--ease), box-shadow 140ms var(--ease);
      }
      .rt-tab-btn:hover:not(.rt-active) {
        color: var(--ink);
      }
      .rt-tab-btn.rt-active {
        background: var(--bg-surface);
        color: var(--accent-cyan);
        border-color: var(--accent-cyan);
        box-shadow: 0 0 10px var(--accent-cyan-glow);
      }

      /* Panel */
      .rt-panel {
        display: flex;
        flex-direction: column;
        gap: 9px;
        padding: 10px;
        background: var(--bg-surface);
        border: 1px solid var(--border);
        border-radius: 10px;
      }

      .rt-field-label {
        font-size: 11px;
        font-weight: 600;
        color: var(--ink-muted);
      }

      /* 1-Click Tactile Chip Grid & Segmented Bar */
      .rt-chip-group {
        display: flex;
        flex-wrap: wrap;
        gap: 5px;
      }
      .rt-chip-btn {
        min-height: 27px;
        padding: 4px 9px;
        border-radius: 6px;
        border: 1px solid var(--border);
        background: var(--bg-well);
        color: var(--ink-muted);
        font-size: 11px;
        font-weight: 600;
        font-variant-numeric: tabular-nums;
        cursor: pointer;
        transition: color 140ms var(--ease), background-color 140ms var(--ease), border-color 140ms var(--ease), box-shadow 140ms var(--ease);
      }
      .rt-chip-btn:hover:not(:disabled):not(.rt-active) {
        color: var(--ink);
        border-color: var(--border-strong);
      }
      .rt-chip-btn.rt-active {
        background: var(--accent-cyan-soft);
        color: var(--accent-cyan);
        border-color: var(--accent-cyan);
        box-shadow: 0 0 8px var(--accent-cyan-glow);
      }
      .rt-chip-btn:disabled {
        opacity: 0.4;
        cursor: not-allowed;
      }

      .rt-seg-row {
        display: grid;
        grid-auto-flow: column;
        grid-auto-columns: 1fr;
        gap: 3px;
        padding: 3px;
        background: var(--bg-well);
        border: 1px solid var(--border);
        border-radius: 7px;
      }
      .rt-seg-btn {
        padding: 5px 4px;
        border-radius: 5px;
        border: 1px solid transparent;
        background: transparent;
        color: var(--ink-muted);
        font-size: 11px;
        font-weight: 700;
        cursor: pointer;
        transition: color 140ms var(--ease), background-color 140ms var(--ease), border-color 140ms var(--ease);
      }
      .rt-seg-btn:hover:not(:disabled):not(.rt-active) {
        color: var(--ink);
      }
      .rt-seg-btn.rt-active {
        background: var(--bg-surface);
        color: var(--accent-cyan);
        border-color: var(--accent-cyan);
      }

      .rt-select {
        width: 100%;
        padding: 7px 9px;
        background: var(--bg-well);
        color: var(--ink);
        border: 1px solid var(--border);
        border-radius: 7px;
        font-size: 12px;
        outline: none;
      }
      .rt-select:focus {
        border-color: var(--accent-cyan);
      }
      .rt-select:disabled {
        opacity: 0.45;
      }

      /* 3D Arcade CTA Button */
      .rt-btn {
        margin-top: 2px;
        padding: 9px 12px;
        font-size: 12.5px;
        font-weight: 700;
        border-radius: 8px;
        border: 1px solid var(--border);
        cursor: pointer;
        background: var(--bg-well);
        color: var(--ink);
        text-align: center;
        transition: transform 110ms var(--ease), box-shadow 140ms var(--ease), background-color 140ms var(--ease);
      }
      .rt-btn.rt-primary {
        background: var(--accent-magenta);
        color: #ffffff;
        border-color: var(--accent-magenta);
        box-shadow: 0 3px 0 var(--accent-magenta-deep), 0 6px 16px var(--accent-magenta-glow);
      }
      .rt-btn:disabled {
        opacity: 0.42;
        cursor: not-allowed;
        box-shadow: none;
      }
      .rt-btn.rt-primary:not(:disabled):hover {
        background: var(--accent-magenta-hover);
        transform: translateY(-1px);
      }
      .rt-btn.rt-primary:not(:disabled):active {
        transform: translateY(2px);
        box-shadow: 0 1px 0 var(--accent-magenta-deep);
      }

      /* Footer */
      .rt-dd-footer {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding-top: 6px;
        border-top: 1px solid var(--border);
      }
      .rt-link-btn {
        background: none;
        border: none;
        color: var(--ink-muted);
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
        padding: 2px 3px;
        transition: color 140ms var(--ease);
      }
      .rt-link-btn:hover {
        color: var(--accent-cyan);
      }

      /* Mini Progress Bar Popup Stack */
      .rt-progress-stack {
        position: fixed;
        width: 280px;
        max-width: calc(100vw - 16px);
        display: flex;
        flex-direction: column;
        gap: 7px;
        pointer-events: none;
        z-index: 25;
      }

      .rt-progress-card {
        position: relative;
        padding: 10px 11px;
        background: var(--bg-chassis);
        border: 1.5px solid var(--accent-cyan);
        border-radius: 10px;
        box-shadow: 0 0 14px var(--accent-cyan-glow), var(--shell-shadow);
        pointer-events: auto;
        color: var(--ink);
      }
      .rt-progress-card.rt-done {
        border-color: var(--ok);
      }
      .rt-progress-card.rt-error {
        border-color: var(--danger);
        box-shadow: var(--shell-shadow);
      }

      .rt-prog-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        margin-bottom: 6px;
      }
      .rt-prog-left {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
        flex: 1;
      }
      .rt-prog-badge {
        font-size: 10px;
        font-weight: 700;
        padding: 2px 6px;
        border-radius: 5px;
        background: var(--accent-cyan-soft);
        border: 1px solid var(--accent-cyan);
        color: var(--accent-cyan);
        flex: none;
      }
      .rt-prog-stage {
        font-size: 11px;
        font-weight: 700;
        color: var(--ink);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .rt-progress-card.rt-done .rt-prog-stage { color: var(--ok); }
      .rt-progress-card.rt-error .rt-prog-stage { color: var(--danger); }

      .rt-prog-right {
        display: flex;
        align-items: center;
        gap: 6px;
        flex: none;
      }
      .rt-prog-pct {
        font-size: 11.5px;
        font-weight: 700;
        font-variant-numeric: tabular-nums;
        color: var(--ink);
      }

      .rt-mini-action {
        width: 22px;
        height: 22px;
        padding: 0;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        background: var(--danger-soft);
        color: var(--danger);
        border: 1px solid var(--danger);
        border-radius: 6px;
        cursor: pointer;
        font-size: 10px;
        line-height: 1;
        transition: background-color 140ms var(--ease), color 140ms var(--ease);
      }
      .rt-mini-action:hover:not(:disabled) {
        background: var(--danger);
        color: #ffffff;
      }
      .rt-mini-action.rt-close {
        color: var(--ink-muted);
        border-color: var(--border);
        background: var(--bg-surface);
        font-size: 13px;
      }
      .rt-mini-action.rt-close:hover {
        color: var(--accent-cyan);
        border-color: var(--accent-cyan);
      }
      .rt-mini-action:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }

      .rt-seg-bar {
        height: 11px;
        border: 1px solid var(--border);
        border-radius: 5px;
        background: var(--bg-deep);
        padding: 2px;
        overflow: hidden;
      }
      .rt-seg-fill {
        height: 100%;
        width: 0%;
        border-radius: 3px;
        background-image:
          repeating-linear-gradient(
            to right,
            var(--bg-deep) 0, var(--bg-deep) 2px,
            transparent 2px, transparent 8px
          ),
          linear-gradient(90deg, var(--accent-cyan), var(--accent-magenta));
        transition: width 220ms var(--ease);
      }
      .rt-progress-card.rt-done .rt-seg-fill {
        background-image:
          repeating-linear-gradient(
            to right,
            var(--bg-deep) 0, var(--bg-deep) 2px,
            transparent 2px, transparent 8px
          ),
          linear-gradient(90deg, var(--ok), var(--ok));
      }

      .rt-prog-sub {
        display: flex;
        justify-content: space-between;
        gap: 6px;
        font-size: 11px;
        font-variant-numeric: tabular-nums;
        color: var(--ink-muted);
        margin-top: 5px;
      }
      .rt-prog-msg {
        font-size: 11px;
        margin-top: 5px;
        color: var(--ok);
        word-break: break-word;
      }
      .rt-progress-card.rt-error .rt-prog-msg {
        color: var(--danger);
      }
      .rt-prog-hint {
        margin-top: 5px;
        font-size: 11px;
        color: var(--accent-amber);
      }
      .rt-prog-hint button {
        background: none;
        border: none;
        color: var(--accent-cyan);
        text-decoration: underline;
        cursor: pointer;
        font-size: 11px;
        font-weight: 600;
        padding: 0;
      }

      @media (prefers-reduced-motion: reduce) {
        * {
          animation-duration: 0.001ms !important;
          animation-iteration-count: 1 !important;
          transition: none !important;
        }
      }
    `;
  }

  /* ---------------------------------------------------------------- */
  /* Shadow DOM Mount / Teardown / Fullscreen Reparenting              */
  /* ---------------------------------------------------------------- */
  function injectFontFace() {
    if (fontStyleEl && fontStyleEl.isConnected) return;
    const existing = document.querySelector("style[data-retrotube-font]");
    if (existing) {
      fontStyleEl = existing;
      return;
    }
    const style = document.createElement("style");
    style.setAttribute("data-retrotube-font", "1");
    style.textContent =
      `@font-face { font-family: "RetroTubeUI"; src: url("${UI_FONT_URL}") format("woff2"); font-weight: 300 700; font-display: swap; }\n` +
      `@font-face { font-family: "RetroTubePixel"; src: url("${FONT_URL}") format("truetype"); font-display: swap; }`;
    (document.head || document.documentElement).appendChild(style);
    fontStyleEl = style;
  }

  function getFullscreenParent() {
    const fs = document.fullscreenElement || document.webkitFullscreenElement;
    if (fs && fs.tagName !== "VIDEO" && fs.tagName !== "AUDIO" && fs.tagName !== "IFRAME") {
      return fs;
    }
    return document.documentElement;
  }

  function reparentOverlayHost() {
    if (!hostEl) return;
    const targetParent = getFullscreenParent();
    if (targetParent && hostEl.parentNode !== targetParent) {
      try {
        targetParent.appendChild(hostEl);
      } catch (_) {}
    }
    scheduleReposition();
  }

  function applyThemeToUi() {
    if (!uiRoot) return;
    uiRoot.classList.toggle("light-theme", resolveTheme() === "light");
  }

  function mountShadowUi() {
    if (hostEl && hostEl.isConnected) {
      applyThemeToUi();
      return;
    }
    injectFontFace();

    hostEl = document.createElement("div");
    hostEl.id = "retrotube-overlay-root";
    hostEl.style.cssText =
      "position:fixed !important;inset:0 !important;width:0 !important;height:0 !important;" +
      "overflow:visible !important;z-index:2147483647 !important;pointer-events:none !important;" +
      "margin:0 !important;padding:0 !important;border:0 !important;background:transparent !important;";

    shadowRoot = hostEl.attachShadow({ mode: "closed" });

    const styleEl = document.createElement("style");
    styleEl.textContent = buildShadowCss();
    shadowRoot.appendChild(styleEl);

    uiRoot = document.createElement("div");
    uiRoot.className = "rt-root";
    applyThemeToUi();

    iconsLayer = document.createElement("div");
    iconsLayer.className = "rt-icons-layer";

    dockLayer = document.createElement("div");
    dockLayer.className = "rt-dock-layer";

    progressLayer = document.createElement("div");
    progressLayer.className = "rt-progress-layer";

    dropdownLayer = document.createElement("div");
    dropdownLayer.className = "rt-dropdown-layer";

    uiRoot.appendChild(iconsLayer);
    uiRoot.appendChild(dockLayer);
    uiRoot.appendChild(progressLayer);
    uiRoot.appendChild(dropdownLayer);
    shadowRoot.appendChild(uiRoot);

    getFullscreenParent().appendChild(hostEl);
    uiMounted = true;
  }

  function teardownShadowUi() {
    closeDropdown();
    for (const job of activeJobs.values()) {
      if (job.dismissTimer) {
        clearTimeout(job.dismissTimer);
        job.dismissTimer = null;
      }
      job.cardEl = null;
    }
    activeJobs.clear();
    progressStacks.clear();

    for (const entry of trackedMedia.values()) {
      if (entry.btnEl) {
        entry.btnEl.remove();
        entry.btnEl = null;
      }
    }
    dockBtn = null;

    if (hostEl) {
      hostEl.remove();
      hostEl = null;
    }
    if (fontStyleEl) {
      fontStyleEl.remove();
      fontStyleEl = null;
    }
    shadowRoot = null;
    uiRoot = null;
    iconsLayer = null;
    dockLayer = null;
    progressLayer = null;
    dropdownLayer = null;
    uiMounted = false;
  }

  /* ---------------------------------------------------------------- */
  /* Media Classification, URL Resolution & DOM Tracks                 */
  /* ---------------------------------------------------------------- */
  function isElementVisibleForOverlay(el) {
    if (!el || !el.isConnected) return { visible: false, rect: null };
    const style = window.getComputedStyle(el);
    if (
      !style ||
      style.display === "none" ||
      style.visibility === "hidden" ||
      parseFloat(style.opacity) === 0
    ) {
      return { visible: false, rect: null };
    }
    const rect = el.getBoundingClientRect();
    const tag = (el.tagName || "").toUpperCase();
    if (tag === "VIDEO") {
      return { visible: rect.width >= 100 && rect.height >= 60, rect };
    }
    if (tag === "AUDIO") {
      return { visible: rect.width >= 40 && rect.height >= 20, rect };
    }
    return { visible: false, rect };
  }

  function getDirectElementSrc(el) {
    if (!el) return "";
    const candidates = [el.currentSrc, el.src];
    const sources = el.querySelectorAll ? el.querySelectorAll("source[src]") : [];
    for (const s of sources) {
      candidates.push(s.src || s.getAttribute("src"));
    }
    for (const raw of candidates) {
      const abs = toAbsoluteHttpUrl(raw);
      if (abs) return abs;
    }
    return "";
  }

  function isDedicatedVideoPage(urlStr) {
    try {
      const u = new URL(urlStr);
      const p = u.pathname.toLowerCase();
      if (u.searchParams.has("v") && p.includes("watch")) return true;
      if (/^\/(shorts|embed|video|videos|reel|reels|clip|p|track|tracks)\//i.test(p)) return true;
      if (/\/status\/\d+/i.test(p)) return true;
      if (/\/comments\/[a-z0-9]+/i.test(p)) return true;
      if (/vimeo\.com$/i.test(u.hostname) && /^\/\d+/.test(p)) return true;
      if (/youtu\.be$/i.test(u.hostname) && p.length > 2) return true;
    } catch (_) {}
    return false;
  }

  function findNearestCardVideoLink(el) {
    if (!el || !el.parentElement) return "";
    const LINK_PATTERNS = [
      /\/watch\?.*v=/i,
      /\/shorts\/[A-Za-z0-9_-]+/i,
      /\/status\/\d+/i,
      /\/comments\/[a-z0-9]+/i,
      /\/reels?\/[A-Za-z0-9_-]+/i,
      /\/videos?\/[A-Za-z0-9_-]+/i,
      /\/clip\/[A-Za-z0-9_-]+/i,
      /youtu\.be\/[A-Za-z0-9_-]+/i,
      /vimeo\.com\/\d+/i,
    ];

    let node = el.parentElement;
    for (let depth = 0; depth < 8 && node && node !== document.body && node !== document.documentElement; depth++) {
      const links = node.querySelectorAll ? node.querySelectorAll("a[href]") : [];
      if (links.length > 0 && links.length <= 24) {
        for (const a of links) {
          const href = toAbsoluteHttpUrl(a.href || a.getAttribute("href"));
          if (!href) continue;
          if (LINK_PATTERNS.some((re) => re.test(href))) {
            return href;
          }
        }
      }
      node = node.parentElement;
    }
    return "";
  }

  function collectDomTracks(el) {
    if (!el || !el.querySelectorAll) return [];
    const tracks = [];
    const seen = new Set();
    const els = el.querySelectorAll("track[src]");
    for (const tr of els) {
      const kind = (tr.kind || tr.getAttribute("kind") || "subtitles").toLowerCase();
      if (kind && kind !== "subtitles" && kind !== "captions") continue;
      const url = toAbsoluteHttpUrl(tr.src || tr.getAttribute("src"));
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const lang = (tr.srclang || tr.getAttribute("srclang") || guessLangFromUrl(url) || "und").trim();
      const label = (tr.label || tr.getAttribute("label") || "").trim() || formatLangName(lang);
      tracks.push({
        url,
        lang,
        name: label,
        source: "dom",
        downloadKind: "direct_subtitle",
        httpHeaders: getDefaultHeaders(),
      });
    }
    return tracks;
  }

  function collectSniffedSubtitles() {
    const subs = [];
    const seen = new Set();
    for (const s of getNormalizedStreams()) {
      if (s.kind !== "subtitle" || seen.has(s.url)) continue;
      seen.add(s.url);
      const lang = guessLangFromUrl(s.url);
      subs.push({
        url: s.url,
        lang,
        name: `${formatLangName(lang)} · ${shortUrlLabel(s.url, "")}`,
        source: "sniffed",
        downloadKind: "direct_subtitle",
        httpHeaders: s.httpHeaders ? { ...getDefaultHeaders(), ...s.httpHeaders } : getDefaultHeaders(),
      });
    }
    return subs;
  }

  function getAvailableMediaStreamsForSwitcher(mediaId) {
    const preferAudio = isAudioOnlyContext(mediaId);
    const streams = getNormalizedStreams()
      .filter((s) => s.kind !== "subtitle")
      .sort((a, b) => {
        const pa = streamKindPriority(a.kind, preferAudio);
        const pb = streamKindPriority(b.kind, preferAudio);
        if (pa !== pb) return pa - pb;
        return (b.timestamp || 0) - (a.timestamp || 0);
      });

    const out = [];
    const seen = new Set();

    // Include direct element src or headless src if http(s)
    if (mediaId === HEADLESS_ID) {
      for (const hs of headlessSources.values()) {
        const abs = toAbsoluteHttpUrl(hs.url);
        if (abs && !seen.has(abs)) {
          seen.add(abs);
          out.push({
            url: abs,
            kind: "audio",
            label: shortUrlLabel(abs, "AUDIO"),
            httpHeaders: hs.httpHeaders || null,
          });
        }
      }
    } else {
      const entry = trackedMedia.get(mediaId);
      if (entry && entry.el) {
        const direct = getDirectElementSrc(entry.el);
        if (direct && !seen.has(direct)) {
          seen.add(direct);
          const tagKind = entry.el.tagName === "AUDIO" ? "audio" : "video";
          out.push({
            url: direct,
            kind: tagKind,
            label: shortUrlLabel(direct, tagKind),
            httpHeaders: null,
          });
        }
      }
    }

    for (const s of streams) {
      if (seen.has(s.url)) continue;
      seen.add(s.url);
      out.push({
        url: s.url,
        kind: s.kind,
        label: shortUrlLabel(s.url, s.kind),
        httpHeaders: s.httpHeaders || null,
      });
    }
    return out;
  }

  function normalizeSoundCloudTrackUrl(rawHref) {
    const abs = toAbsoluteHttpUrl(rawHref);
    if (!abs) return "";
    try {
      const u = new URL(abs);
      if (!/^(?:www\.|m\.)?soundcloud\.com$/i.test(u.hostname)) return abs;
      // Strip playlist/set context query parameter so yt-dlp treats it as a single track
      u.searchParams.delete("in");
      u.searchParams.delete("in_system_playlist");
      u.hash = "";
      const cleaned = u.toString();
      if (typeof RTS.isFeedOrCollectionUrl === "function" && RTS.isFeedOrCollectionUrl(cleaned)) {
        return "";
      }
      return cleaned;
    } catch (_) {
      return "";
    }
  }

  function findActivePlayerTrackUrl() {
    // Only scan when the headless dock or headless dropdown is actually active.
    const headlessActive =
      headlessSources.size > 0 ||
      (openDropdown && openDropdown.mediaId === HEADLESS_ID) ||
      (dockBtn && dockBtn.isConnected);
    if (!headlessActive) return "";

    const host = getEffectiveHostname();

    // 1. SoundCloud persistent bottom playback bar
    if (host === "soundcloud.com" || host.endsWith(".soundcloud.com")) {
      const scSelectors = [
        "a.playbackSoundBadge__titleLink[href]",
        ".playControls a.playbackSoundBadge__avatar[href]",
        ".playbackSoundBadge a[href]",
        ".playControls a[href]",
      ];
      for (const sel of scSelectors) {
        const nodes = document.querySelectorAll(sel);
        for (const a of nodes) {
          const trackUrl = normalizeSoundCloudTrackUrl(a.href || a.getAttribute("href"));
          if (trackUrl) return trackUrl;
        }
      }
      return "";
    }

    // 2. YouTube Music persistent player bar
    if (host === "music.youtube.com") {
      const ytmLink = document.querySelector(
        'ytmusic-player-bar a.yt-simple-endpoint[href*="watch?v="]'
      );
      if (ytmLink) {
        const abs = toAbsoluteHttpUrl(ytmLink.href || ytmLink.getAttribute("href"));
        if (abs) return abs;
      }
      return "";
    }

    // 3. Generic persistent audio player bars (Mixcloud, Bandcamp, podcast web players, etc.)
    // Scope generic fallback selectors to likely player landmarks instead of full-document wildcards.
    const LANDMARK_SEL =
      'footer, aside, [role="region"], [role="complementary"], [class*="player"]';
    const PLAYER_BAR_SEL =
      '.playControls, [class*="playerBar"], [class*="player-bar"], [class*="nowPlaying"], [class*="now-playing"], [class*="playback"]';
    const ITEM_LINK_RE = /\/(watch\?.*v=|track\/|tracks\/|episode\/|song\/|audio\/|video\/)/i;

    const landmarks = document.querySelectorAll(LANDMARK_SEL);
    const seenContainers = new Set();
    const maxLandmarks = Math.min(landmarks.length, 24);

    for (let i = 0; i < maxLandmarks; i++) {
      const landmark = landmarks[i];
      const containers = [];
      if (typeof landmark.matches === "function" && landmark.matches(PLAYER_BAR_SEL)) {
        containers.push(landmark);
      }
      const nested = landmark.querySelectorAll(PLAYER_BAR_SEL);
      for (const n of nested) containers.push(n);

      for (const container of containers) {
        if (seenContainers.has(container)) continue;
        seenContainers.add(container);
        const links = container.querySelectorAll("a[href]");
        if (links.length > 20) continue;
        for (const a of links) {
          const abs = toAbsoluteHttpUrl(a.href || a.getAttribute("href"));
          if (!abs) continue;
          if (typeof RTS.isFeedOrCollectionUrl === "function" && RTS.isFeedOrCollectionUrl(abs)) {
            continue;
          }
          if (ITEM_LINK_RE.test(abs)) return abs;
        }
      }
    }

    return "";
  }

  function findActivePlayerTitle() {
    const host = getEffectiveHostname();

    if (host === "soundcloud.com" || host.endsWith(".soundcloud.com")) {
      const titleLink = document.querySelector("a.playbackSoundBadge__titleLink");
      if (titleLink) {
        const rawTitle =
          titleLink.getAttribute("title") ||
          titleLink.querySelector('[aria-hidden="true"]')?.textContent ||
          titleLink.textContent;
        const artistLink = document.querySelector("a.playbackSoundBadge__lightLink");
        const artist = cleanTitleHint(artistLink ? artistLink.textContent : "");
        const track = cleanTitleHint(rawTitle);
        if (track) return artist && !track.includes(artist) ? `${artist} - ${track}` : track;
      }
    }

    try {
      const meta = navigator.mediaSession && navigator.mediaSession.metadata;
      if (meta && meta.title) {
        const t = cleanTitleHint(meta.title);
        const a = cleanTitleHint(meta.artist || "");
        if (t) return a && !t.includes(a) ? `${a} - ${t}` : t;
      }
    } catch (_) {}

    return cleanTitleHint(document.title) || host || "RetroTube Media";
  }

  function getHeadlessTrackSignature() {
    const trackUrl = findActivePlayerTrackUrl();
    const title = findActivePlayerTitle();
    const newestHls = getNormalizedStreams().find((s) => s.kind === "hls" || s.kind === "dash");
    return `${trackUrl}|${title}|${newestHls ? newestHls.url : ""}`;
  }

  function syncHeadlessTrackState() {
    const sig = getHeadlessTrackSignature();
    if (lastHeadlessTrackSignature && sig !== lastHeadlessTrackSignature) {
      headlessProbeState = { loading: false, url: null, result: null };
      headlessSelectedStreamUrl = null;
    }
    lastHeadlessTrackSignature = sig;
  }

  function resolveCandidates(mediaId) {
    const hostname = getEffectiveHostname();
    const knownExtractor = RTS.isKnownExtractorHost(hostname);
    const isFeedPage =
      typeof RTS.isFeedOrCollectionUrl === "function" && RTS.isFeedOrCollectionUrl(location.href);
    const defaultHeaders = getDefaultHeaders();
    const preferAudio = isAudioOnlyContext(mediaId);

    const mediaStreams = getNormalizedStreams()
      .filter((s) => s.kind !== "subtitle")
      .sort((a, b) => {
        const pa = streamKindPriority(a.kind, preferAudio);
        const pb = streamKindPriority(b.kind, preferAudio);
        if (pa !== pb) return pa - pb;
        return (b.timestamp || 0) - (a.timestamp || 0);
      });

    const streamHeaderMap = new Map();
    for (const s of mediaStreams) {
      if (s.httpHeaders) streamHeaderMap.set(s.url, s.httpHeaders);
    }

    const candidates = [];
    const addCandidate = (u) => {
      const abs = toAbsoluteHttpUrl(u);
      if (abs && !candidates.includes(abs)) candidates.push(abs);
    };

    let titleHint = cleanTitleHint(document.title) || hostname || "RetroTube Media";
    let selectedStreamUrl = null;

    if (mediaId === HEADLESS_ID) {
      titleHint = findActivePlayerTitle();
      const activeHeadless = Array.from(headlessSources.values()).sort(
        (a, b) => (b.playing ? 1 : 0) - (a.playing ? 1 : 0) || (b.lastSeen || 0) - (a.lastSeen || 0)
      );
      const activeTrackUrl = findActivePlayerTrackUrl();
      selectedStreamUrl = headlessSelectedStreamUrl;
      if (selectedStreamUrl) addCandidate(selectedStreamUrl);

      if (knownExtractor) {
        // 1. Exact track link from persistent player bar (e.g. SoundCloud /feed player)
        if (activeTrackUrl) addCandidate(activeTrackUrl);
        // 2. Current page URL ONLY when it is not a feed/collection/profile page
        if (!isFeedPage) addCandidate(location.href);
        // 3. Direct headless audio URLs & sniffed full HLS/DASH/audio streams
        for (const hs of activeHeadless) addCandidate(hs.url);
        for (const s of mediaStreams) addCandidate(s.url);
      } else {
        if (activeTrackUrl) addCandidate(activeTrackUrl);
        for (const hs of activeHeadless) addCandidate(hs.url);
        for (const s of mediaStreams) addCandidate(s.url);
        if (!isFeedPage) addCandidate(location.href);
      }
    } else {
      const entry = trackedMedia.get(mediaId);
      const el = entry ? entry.el : null;
      titleHint = getMediaTitleHint(el);
      selectedStreamUrl = entry ? entry.selectedStreamUrl : null;
      const directSrc = getDirectElementSrc(el);

      if (selectedStreamUrl) {
        addCandidate(selectedStreamUrl);
      }

      if (knownExtractor) {
        const canonical = isDedicatedVideoPage(location.href)
          ? location.href
          : findNearestCardVideoLink(el) || (!isFeedPage ? location.href : "");
        if (canonical) addCandidate(canonical);
        if (directSrc) addCandidate(directSrc);
        for (const s of mediaStreams) addCandidate(s.url);
      } else {
        if (directSrc) addCandidate(directSrc);
        for (const s of mediaStreams) addCandidate(s.url);
        if (!isFeedPage) addCandidate(location.href);
      }
    }

    const primaryUrl = candidates[0] || (!isFeedPage ? location.href : "");
    const fallbackUrls = candidates.slice(1, 6);
    const matchedHeaders = streamHeaderMap.get(primaryUrl);
    const httpHeaders = matchedHeaders ? { ...defaultHeaders, ...matchedHeaders } : defaultHeaders;

    return {
      url: primaryUrl,
      fallbackUrls,
      httpHeaders,
      titleHint,
    };
  }

  let headlessSelectedStreamUrl = null;
  let headlessProbeState = { loading: false, url: null, result: null };
  let lastHeadlessTrackSignature = "";

  function isAudioOnlyContext(mediaId) {
    if (mediaId === HEADLESS_ID) return true;
    const entry = trackedMedia.get(mediaId);
    if (!entry || !entry.el) return false;
    if (entry.el.tagName === "AUDIO") return true;
    const info = entry.probeState && entry.probeState.result && entry.probeState.result.info;
    if (info && info.has_video === false && info.has_audio === true) return true;
    return false;
  }

  /* ---------------------------------------------------------------- */
  /* Floating Icons & Headless Audio Dock                              */
  /* ---------------------------------------------------------------- */
  function createFloatingIconButton(mediaId) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "rt-float-btn";
    btn.title = "RetroTube Downloader";
    btn.setAttribute("aria-label", "RetroTube Downloader");

    const img = document.createElement("img");
    img.src = ICON_URL;
    img.alt = "RetroTube";
    btn.appendChild(img);

    btn.addEventListener("mouseenter", () => {
      const entry = trackedMedia.get(mediaId);
      if (entry) entry.hoveringBtn = true;
      scheduleReposition();
    });
    btn.addEventListener("mouseleave", () => {
      const entry = trackedMedia.get(mediaId);
      if (entry) entry.hoveringBtn = false;
      scheduleReposition();
    });
    btn.addEventListener("click", (e) => {
      if (!e.isTrusted) return;
      e.preventDefault();
      e.stopPropagation();
      toggleDropdown(mediaId, btn);
    });

    if (iconsLayer) iconsLayer.appendChild(btn);
    return btn;
  }

  function ensureTrackedVisibleMedia(el, markPlayed) {
    if (!isActive || !el) return null;
    ensureUiMounted();
    let mediaId = elementToId.get(el);
    let entry = mediaId ? trackedMedia.get(mediaId) : null;

    if (!entry) {
      mediaId = "media_" + nextMediaSeq++;
      elementToId.set(el, mediaId);
      entry = {
        id: mediaId,
        el,
        hasPlayed: !!markPlayed,
        inViewport: true,
        hoveringBtn: false,
        lastSrcSignature: el.currentSrc || el.src || "",
        selectedStreamUrl: null,
        probeState: { loading: false, url: null, result: null },
        btnEl: createFloatingIconButton(mediaId),
      };
      trackedMedia.set(mediaId, entry);

      // Remove from headless if previously tracked there
      headlessSources.delete("dom_" + mediaId);

      if (resizeObserver) {
        try { resizeObserver.observe(el); } catch (_) {}
      }
      if (intersectionObserver) {
        try { intersectionObserver.observe(el); } catch (_) {}
      }
    } else if (markPlayed) {
      entry.hasPlayed = true;
    }

    if (!entry.btnEl && iconsLayer) {
      entry.btnEl = createFloatingIconButton(mediaId);
    }

    scheduleReposition();
    return entry;
  }

  function setHeadlessSource(id, record) {
    if (!headlessSources.has(id) && headlessSources.size >= MAX_HEADLESS_SOURCES) {
      // Evict oldest non-playing entry first; if all are playing, evict oldest overall.
      let evictKey = null;
      let evictTime = Infinity;
      for (const [k, v] of headlessSources.entries()) {
        if (!v.playing && (v.lastSeen || 0) < evictTime) {
          evictTime = v.lastSeen || 0;
          evictKey = k;
        }
      }
      if (evictKey === null) {
        evictTime = Infinity;
        for (const [k, v] of headlessSources.entries()) {
          if ((v.lastSeen || 0) < evictTime) {
            evictTime = v.lastSeen || 0;
            evictKey = k;
          }
        }
      }
      if (evictKey !== null) {
        headlessSources.delete(evictKey);
      }
    }
    headlessSources.set(id, record);
  }

  function hasHeadlessMedia() {
    if (!settings.headlessAudioDock) return false;
    if (headlessSources.size > 0) return true;
    // Also show dock if there is a sniffed audio stream and no visible playing media in this frame
    const hasVisiblePlaying = Array.from(trackedMedia.values()).some((e) => e.hasPlayed && e.el && e.el.isConnected);
    if (!hasVisiblePlaying) {
      const hasSniffedAudio = getNormalizedStreams().some((s) => s.kind === "audio");
      if (hasSniffedAudio) return true;
    }
    return false;
  }

  function updateHeadlessDock() {
    if (!isActive) return;
    const show = hasHeadlessMedia();
    if (!show) {
      if (dockBtn) {
        dockBtn.remove();
        dockBtn = null;
      }
      if (openDropdown && openDropdown.mediaId === HEADLESS_ID) {
        closeDropdown();
      }
      maybeSuspendIdleUiListeners();
      return;
    }

    if (!dockLayer) return;

    if (!dockBtn) {
      dockBtn = document.createElement("button");
      dockBtn.type = "button";
      dockBtn.className = "rt-dock-btn";
      dockBtn.title = "RetroTube Audio Dock";
      dockBtn.setAttribute("aria-label", "RetroTube Audio Dock");

      const img = document.createElement("img");
      img.src = ICON_URL;
      img.alt = "RetroTube";

      const lbl = document.createElement("span");
      lbl.className = "rt-dock-label";
      lbl.textContent = "AUDIO";

      const led = document.createElement("span");
      led.className = "rt-dock-led";

      dockBtn.appendChild(img);
      dockBtn.appendChild(lbl);
      dockBtn.appendChild(led);

      dockBtn.addEventListener("click", (e) => {
        if (!e.isTrusted) return;
        e.preventDefault();
        e.stopPropagation();
        toggleDropdown(HEADLESS_ID, dockBtn);
      });
      dockLayer.appendChild(dockBtn);
    }

    const anyPlaying = Array.from(headlessSources.values()).some((s) => s.playing);
    dockBtn.classList.toggle("rt-playing", anyPlaying);
    dockBtn.classList.toggle("rt-open", !!(openDropdown && openDropdown.mediaId === HEADLESS_ID));
  }

  function registerHiddenDomAudio(el, playing) {
    if (!isActive || !el) return;
    ensureUiMounted();
    let key = hiddenElementToKey.get(el);
    if (!key) {
      key = "hidden_" + nextMediaSeq++;
      hiddenElementToKey.set(el, key);
    }
    setHeadlessSource(key, {
      id: key,
      kind: "hidden_dom",
      tagName: (el.tagName || "AUDIO").toLowerCase(),
      url: getDirectElementSrc(el),
      playing: !!playing,
      el,
      lastSeen: Date.now(),
    });
    updateHeadlessDock();
  }

  function handleDomMediaPlayback(el, fromInitialScan) {
    if (!isActive || !el || !(el instanceof HTMLMediaElement)) return;
    const { visible } = isElementVisibleForOverlay(el);
    if (visible) {
      // If it was previously registered as hidden DOM audio, clean that entry
      const hiddenKey = hiddenElementToKey.get(el);
      if (hiddenKey) {
        headlessSources.delete(hiddenKey);
        hiddenElementToKey.delete(el);
        updateHeadlessDock();
      }
      ensureTrackedVisibleMedia(el, true);
    } else if (!fromInitialScan || (!el.paused && !el.ended)) {
      registerHiddenDomAudio(el, !el.paused && !el.ended);
    }
  }

  function handleDomMediaMetadata(el) {
    if (!isActive || !el || !(el instanceof HTMLMediaElement)) return;
    const mediaId = elementToId.get(el);
    if (mediaId && trackedMedia.has(mediaId)) {
      const entry = trackedMedia.get(mediaId);
      const sig = el.currentSrc || el.src || "";
      if (sig && sig !== entry.lastSrcSignature) {
        entry.lastSrcSignature = sig;
        entry.selectedStreamUrl = null;
        entry.probeState = { loading: false, url: null, result: null };
      }
      if (!el.paused && !el.ended) {
        entry.hasPlayed = true;
      }
      scheduleReposition();
      if (openDropdown && openDropdown.mediaId === mediaId) {
        refreshDropdownDynamicLists();
      }
      return;
    }

    // If element is already playing, promote immediately
    if (!el.paused && !el.ended && el.readyState >= 2) {
      handleDomMediaPlayback(el, false);
      return;
    }

    // In hover mode, allow visible loaded media elements to be hover-discoverable
    if (settings.visibilityMode === "hover") {
      const { visible } = isElementVisibleForOverlay(el);
      if (visible && (el.currentSrc || el.src || el.readyState >= 1)) {
        ensureTrackedVisibleMedia(el, false);
      }
    }
  }

  function handleDomMediaEmptied(el) {
    if (!isActive || !el) return;
    const mediaId = elementToId.get(el);
    if (!mediaId) return;
    const entry = trackedMedia.get(mediaId);
    if (!entry) return;
    entry.lastSrcSignature = "";
    entry.selectedStreamUrl = null;
    entry.probeState = { loading: false, url: null, result: null };
  }

  function scanExistingMedia() {
    if (!isActive) return;
    const nodes = document.querySelectorAll("video, audio");
    for (const el of nodes) {
      if (!el.paused && !el.ended && el.readyState >= 2) {
        handleDomMediaPlayback(el, true);
      } else if (el.currentTime > 0 && el.readyState >= 1) {
        const { visible } = isElementVisibleForOverlay(el);
        if (visible) ensureTrackedVisibleMedia(el, true);
      } else if (settings.visibilityMode === "hover") {
        const { visible } = isElementVisibleForOverlay(el);
        if (visible && (el.currentSrc || el.src || el.readyState >= 1)) {
          ensureTrackedVisibleMedia(el, false);
        }
      }
    }
    updateHeadlessDock();
    scheduleReposition();
  }

  /* ---------------------------------------------------------------- */
  /* Repositioning & Visibility Logic                                  */
  /* ---------------------------------------------------------------- */
  function isPointerOverRect(rect) {
    if (!rect) return false;
    return (
      lastPointerX >= rect.left - 8 &&
      lastPointerX <= rect.right + 8 &&
      lastPointerY >= rect.top - 8 &&
      lastPointerY <= rect.bottom + 8
    );
  }

  function computeIconPlan(mediaId, entry, vis, vw, vh) {
    const isOpen = !!(openDropdown && openDropdown.mediaId === mediaId);
    const visible = !!(vis && vis.visible);
    const rect = vis ? vis.rect : null;
    const inView =
      visible &&
      rect &&
      rect.bottom > 10 &&
      rect.top < vh - 10 &&
      rect.right > 10 &&
      rect.left < vw - 10;

    if (!inView) {
      return { mediaId, entry, isOpen, show: false, top: 0, left: 0 };
    }

    let show = false;
    if (isOpen) {
      show = true;
    } else if (settings.visibilityMode === "hover") {
      show = entry.hoveringBtn || isPointerOverRect(rect);
    } else {
      show = entry.hasPlayed;
    }

    if (!show) {
      return { mediaId, entry, isOpen, show: false, top: 0, left: 0 };
    }

    const btnSize = 32;
    const inset = 8;
    const minTop = Math.max(4, rect.top + inset);
    const maxTop = Math.max(minTop, rect.bottom - btnSize - inset);
    const top = Math.round(Math.min(Math.max(rect.top + inset, 4), maxTop));

    let left =
      settings.iconPosition === "top-left"
        ? rect.left + inset
        : rect.right - btnSize - inset;
    left = Math.round(Math.max(4, Math.min(left, vw - btnSize - 4)));

    return { mediaId, entry, isOpen, show: true, top, left };
  }

  function applyIconPlan(plan) {
    const btn = plan.entry && plan.entry.btnEl;
    if (!btn) return;
    btn.classList.toggle("rt-open", plan.isOpen);
    btn.classList.toggle("rt-hidden", !plan.show);
    if (!plan.show) return;
    btn.style.top = `${plan.top}px`;
    btn.style.left = `${plan.left}px`;
  }

  function computeProgressStackPlan(mediaId, stackEl, stackHeight, vis, vw, vh, dockVisible) {
    const stackWidth = 280;
    if (vis && vis.visible && vis.rect && vis.rect.bottom > 0 && vis.rect.top < vh) {
      const rect = vis.rect;
      // Prefer directly above the media element; if too close to viewport top, tuck inside top edge
      let top = rect.top - stackHeight - 6;
      if (top < 6) {
        top = Math.max(6, rect.top + 8);
      }
      top = Math.round(Math.min(top, Math.max(6, vh - stackHeight - 6)));

      let left =
        settings.iconPosition === "top-left"
          ? rect.left + 8
          : rect.right - stackWidth - 8;
      left = Math.round(Math.max(8, Math.min(left, vw - stackWidth - 8)));

      return { stackEl, anchored: true, top, left, bottom: 0 };
    }

    // Fallback (Headless Audio Dock or detached/offscreen media): anchor above bottom-right dock
    return { stackEl, anchored: false, top: 0, left: 0, bottom: dockVisible ? 56 : 16 };
  }

  function applyProgressStackPlan(plan) {
    const stackEl = plan.stackEl;
    if (plan.anchored) {
      stackEl.style.top = `${plan.top}px`;
      stackEl.style.left = `${plan.left}px`;
      stackEl.style.right = "auto";
      stackEl.style.bottom = "auto";
    } else {
      stackEl.style.top = "auto";
      stackEl.style.left = "auto";
      stackEl.style.right = "16px";
      stackEl.style.bottom = `${plan.bottom}px`;
    }
  }

  function computeDropdownPlan(dd, aRect, ddWidth, ddHeight, vw, vh) {
    const margin = 8;

    // Vertical: prefer below anchor; flip above if bottom clips
    let top = aRect.bottom + 6;
    if (top + ddHeight + margin > vh) {
      const aboveTop = aRect.top - ddHeight - 6;
      if (aboveTop >= margin) {
        top = aboveTop;
      } else {
        top = Math.max(margin, vh - ddHeight - margin);
      }
    }

    // Horizontal: align right edge if anchor is on right half, else align left edge
    let left;
    if (aRect.left + aRect.width / 2 > vw / 2) {
      left = aRect.right - ddWidth;
    } else {
      left = aRect.left;
    }
    left = Math.max(margin, Math.min(left, vw - ddWidth - margin));

    return {
      dd,
      close: false,
      top: Math.round(top),
      left: Math.round(left),
    };
  }

  function positionProgressStack(mediaId) {
    const stackEl = progressStacks.get(mediaId);
    if (!stackEl || !stackEl.isConnected) return;

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const stackHeight = stackEl.offsetHeight || 72;
    const dockVisible = !!(dockBtn && dockBtn.isConnected);
    let vis = null;
    if (mediaId !== HEADLESS_ID) {
      const entry = trackedMedia.get(mediaId);
      if (entry && entry.el && entry.el.isConnected && entry.inViewport !== false) {
        vis = isElementVisibleForOverlay(entry.el);
      }
    }
    applyProgressStackPlan(
      computeProgressStackPlan(mediaId, stackEl, stackHeight, vis, vw, vh, dockVisible)
    );
  }

  function positionOpenDropdown() {
    if (!openDropdown || !openDropdown.el || !openDropdown.el.isConnected) return;
    const dd = openDropdown.el;
    const anchor = openDropdown.anchorEl;
    if (!anchor || !anchor.isConnected) {
      closeDropdown();
      return;
    }
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const aRect = anchor.getBoundingClientRect();
    const ddWidth = dd.offsetWidth || 304;
    const ddHeight = dd.offsetHeight || 280;
    const plan = computeDropdownPlan(dd, aRect, ddWidth, ddHeight, vw, vh);
    dd.style.top = `${plan.top}px`;
    dd.style.left = `${plan.left}px`;
  }

  function runReposition() {
    repositionRaf = 0;
    if (!isActive) return;

    // Detect SPA route transitions (pure state update, zero DOM access)
    if (location.href !== lastPageHref) {
      lastPageHref = location.href;
      for (const entry of trackedMedia.values()) {
        entry.probeState = { loading: false, url: null, result: null };
        entry.selectedStreamUrl = null;
      }
      headlessProbeState = { loading: false, url: null, result: null };
      headlessSelectedStreamUrl = null;
    }

    // -----------------------------------------------------------------
    // PHASE 1: BATCH READS (zero DOM writes in this phase)
    // -----------------------------------------------------------------
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const dockVisible = !!(dockBtn && dockBtn.isConnected);

    const disconnectedIds = [];
    const measuredMedia = new Map();
    const iconPlans = [];
    const iconPlanById = new Map();

    for (const [mediaId, entry] of trackedMedia.entries()) {
      if (!entry.el || !entry.el.isConnected) {
        disconnectedIds.push(mediaId);
        continue;
      }
      if (!entry.btnEl) continue;

      const isOpen = !!(openDropdown && openDropdown.mediaId === mediaId);
      let vis = null;
      // Skip expensive getComputedStyle/getBoundingClientRect for offscreen elements
      // unless the dropdown is currently anchored to this element.
      if (entry.inViewport !== false || isOpen) {
        vis = isElementVisibleForOverlay(entry.el);
        measuredMedia.set(mediaId, vis);
      }

      const plan = computeIconPlan(mediaId, entry, vis, vw, vh);
      iconPlans.push(plan);
      iconPlanById.set(mediaId, plan);
    }

    const progressPlans = [];
    for (const [mediaId, stackEl] of progressStacks.entries()) {
      if (!stackEl || !stackEl.isConnected) continue;
      const stackHeight = stackEl.offsetHeight || 72;
      let vis = null;
      if (mediaId !== HEADLESS_ID) {
        if (measuredMedia.has(mediaId)) {
          vis = measuredMedia.get(mediaId);
        } else {
          const entry = trackedMedia.get(mediaId);
          if (entry && entry.el && entry.el.isConnected && entry.inViewport !== false) {
            vis = isElementVisibleForOverlay(entry.el);
            measuredMedia.set(mediaId, vis);
          }
        }
      }
      progressPlans.push(
        computeProgressStackPlan(mediaId, stackEl, stackHeight, vis, vw, vh, dockVisible)
      );
    }

    let dropdownPlan = null;
    if (openDropdown && openDropdown.el && openDropdown.el.isConnected) {
      const dd = openDropdown.el;
      const anchor = openDropdown.anchorEl;
      if (!anchor || !anchor.isConnected || disconnectedIds.includes(openDropdown.mediaId)) {
        dropdownPlan = { close: true };
      } else {
        const ddWidth = dd.offsetWidth || 304;
        const ddHeight = dd.offsetHeight || 280;
        let aRect = null;
        // If anchored to a floating media button whose new rect was just computed,
        // derive its updated rect without an interleaved read-after-write.
        const plannedIcon =
          openDropdown.mediaId !== HEADLESS_ID ? iconPlanById.get(openDropdown.mediaId) : null;
        if (plannedIcon && plannedIcon.show && plannedIcon.entry.btnEl === anchor) {
          aRect = {
            top: plannedIcon.top,
            left: plannedIcon.left,
            right: plannedIcon.left + 32,
            bottom: plannedIcon.top + 32,
            width: 32,
            height: 32,
          };
        } else {
          aRect = anchor.getBoundingClientRect();
        }
        dropdownPlan = computeDropdownPlan(dd, aRect, ddWidth, ddHeight, vw, vh);
      }
    }

    // -----------------------------------------------------------------
    // PHASE 2: BATCH WRITES (zero DOM reads in this phase)
    // -----------------------------------------------------------------
    for (const mediaId of disconnectedIds) {
      const entry = trackedMedia.get(mediaId);
      if (entry && entry.btnEl) entry.btnEl.remove();
      trackedMedia.delete(mediaId);
    }

    for (const plan of iconPlans) {
      applyIconPlan(plan);
    }

    for (const plan of progressPlans) {
      applyProgressStackPlan(plan);
    }

    if (dropdownPlan) {
      if (dropdownPlan.close) {
        closeDropdown();
      } else if (openDropdown && openDropdown.el === dropdownPlan.dd) {
        dropdownPlan.dd.style.top = `${dropdownPlan.top}px`;
        dropdownPlan.dd.style.left = `${dropdownPlan.left}px`;
      }
    }

    if (disconnectedIds.length > 0) {
      maybeSuspendIdleUiListeners();
    }
  }

  function scheduleReposition() {
    if (!isActive || repositionRaf) return;
    if (trackedMedia.size === 0 && progressStacks.size === 0 && !openDropdown) return;
    repositionRaf = window.requestAnimationFrame(runReposition);
  }

  /* ---------------------------------------------------------------- */
  /* Lazy Probing (bounded cache with TTL)                             */
  /* ---------------------------------------------------------------- */
  function getProbeCache(url) {
    if (!url) return null;
    const entry = probeCache.get(url);
    if (!entry) return null;
    if (!entry.at || Date.now() - entry.at > PROBE_CACHE_TTL_MS) {
      probeCache.delete(url);
      return null;
    }
    // Refresh recency for LRU eviction
    probeCache.delete(url);
    probeCache.set(url, entry);
    return entry;
  }

  function setProbeCache(url, result) {
    if (!url || !result) return;
    const now = Date.now();
    // Evict expired entries first
    for (const [k, v] of probeCache.entries()) {
      if (!v || !v.at || now - v.at > PROBE_CACHE_TTL_MS) {
        probeCache.delete(k);
      }
    }
    if (probeCache.has(url)) {
      probeCache.delete(url);
    }
    while (probeCache.size >= MAX_PROBE_CACHE) {
      const oldestKey = probeCache.keys().next().value;
      if (oldestKey === undefined) break;
      probeCache.delete(oldestKey);
    }
    probeCache.set(url, result);
  }

  function getProbeStateObj(mediaId) {
    if (mediaId === HEADLESS_ID) return headlessProbeState;
    const entry = trackedMedia.get(mediaId);
    return entry ? entry.probeState : null;
  }

  function requestProbeForMedia(mediaId, force) {
    const stateObj = getProbeStateObj(mediaId);
    if (!stateObj) return;

    const resolved = resolveCandidates(mediaId);
    if (!resolved.url) {
      stateObj.loading = false;
      stateObj.url = "";
      stateObj.result = {
        ok: false,
        url: "",
        resolvedUrl: "",
        error: "No playable stream URL detected yet. Play the track and click ↻.",
      };
      if (openDropdown && openDropdown.mediaId === mediaId) {
        applyProbeResultToDropdown();
      }
      return;
    }

    if (force) {
      probeCache.delete(resolved.url);
    } else {
      const cached = getProbeCache(resolved.url);
      if (cached) {
        stateObj.loading = false;
        stateObj.url = resolved.url;
        stateObj.result = cached;
        if (openDropdown && openDropdown.mediaId === mediaId) {
          applyProbeResultToDropdown();
        }
        return;
      }
      if (stateObj.loading && stateObj.url === resolved.url) {
        return;
      }
    }

    const reqId = uid();
    stateObj.loading = true;
    stateObj.url = resolved.url;
    const safetyTimer = setTimeout(() => {
      const meta = pendingProbes.get(reqId);
      if (!meta) return;
      pendingProbes.delete(reqId);
      if (stateObj.loading && stateObj.url === resolved.url) {
        stateObj.loading = false;
        stateObj.result = {
          ok: false,
          url: resolved.url,
          resolvedUrl: resolved.url,
          error: "Probe timed out",
        };
        if (openDropdown && openDropdown.mediaId === mediaId) {
          applyProbeResultToDropdown();
        }
      }
    }, 25000);
    pendingProbes.set(reqId, { mediaId, url: resolved.url, safetyTimer });

    if (openDropdown && openDropdown.mediaId === mediaId) {
      updateDropdownProbeStatus();
    }

    sendRuntimeMessage({
      cmd: "probe_media",
      id: reqId,
      url: resolved.url,
      fallbackUrls: resolved.fallbackUrls,
      httpHeaders: resolved.httpHeaders,
      titleHint: resolved.titleHint,
      force: !!force,
    }).then((res) => {
      if (res && res.ok === false && pendingProbes.has(reqId)) {
        const meta = pendingProbes.get(reqId);
        if (meta && meta.safetyTimer) clearTimeout(meta.safetyTimer);
        pendingProbes.delete(reqId);
        stateObj.loading = false;
        stateObj.result = {
          ok: false,
          url: resolved.url,
          resolvedUrl: resolved.url,
          error: res.error || "Probe unavailable",
        };
        if (openDropdown && openDropdown.mediaId === mediaId) {
          applyProbeResultToDropdown();
        }
      }
    });
  }

  function handleMediaProbeResult(msg) {
    const reqId = msg.id;
    const meta = reqId ? pendingProbes.get(reqId) : null;
    if (meta) {
      if (meta.safetyTimer) clearTimeout(meta.safetyTimer);
      pendingProbes.delete(reqId);
    }

    const resolvedUrl = msg.url || (meta && meta.url) || "";
    const result = {
      ok: !!msg.ok,
      info: msg.info || null,
      error: msg.error || null,
      resolvedUrl,
      at: Date.now(),
    };

    if (result.ok && resolvedUrl) {
      setProbeCache(resolvedUrl, result);
      if (meta && meta.url && meta.url !== resolvedUrl) {
        setProbeCache(meta.url, result);
      }
    }

    const mediaId = meta ? meta.mediaId : openDropdown ? openDropdown.mediaId : null;
    if (mediaId) {
      const stateObj = getProbeStateObj(mediaId);
      if (stateObj) {
        stateObj.loading = false;
        stateObj.url = resolvedUrl || stateObj.url;
        stateObj.result = result;
      }
      if (openDropdown && openDropdown.mediaId === mediaId) {
        applyProbeResultToDropdown();
      }
    }
  }

  /* ---------------------------------------------------------------- */
  /* 3-Tab Retro Dropdown UI                                           */
  /* ---------------------------------------------------------------- */
  function closeDropdown() {
    if (!openDropdown) return;
    const prevMediaId = openDropdown.mediaId;
    if (openDropdown.el) openDropdown.el.remove();
    openDropdown = null;

    if (prevMediaId === HEADLESS_ID) {
      updateHeadlessDock();
    } else {
      const entry = trackedMedia.get(prevMediaId);
      if (entry && entry.btnEl) {
        entry.btnEl.classList.remove("rt-open");
      }
      scheduleReposition();
    }
    maybeSuspendIdleUiListeners();
  }

  function toggleDropdown(mediaId, anchorEl) {
    if (openDropdown && openDropdown.mediaId === mediaId) {
      closeDropdown();
      return;
    }
    openDropdownFor(mediaId, anchorEl);
  }

  function buildSelectOptions(selectEl, items, preferredValue) {
    selectEl.innerHTML = "";
    let matched = false;
    for (const item of items) {
      const opt = document.createElement("option");
      opt.value = item.value;
      opt.textContent = item.label;
      if (preferredValue != null && item.value === String(preferredValue)) {
        opt.selected = true;
        matched = true;
      }
      selectEl.appendChild(opt);
    }
    return matched;
  }

  function buildChipSelector(items, initialValue, onChange, { segmented = false } = {}) {
    const wrap = document.createElement("div");
    wrap.className = segmented ? "rt-seg-row" : "rt-chip-group";
    const btnClass = segmented ? "rt-seg-btn" : "rt-chip-btn";
    let currentValue = String(initialValue ?? (items[0]?.value ?? ""));
    let currentLabel = items.find((i) => String(i.value) === currentValue)?.label || currentValue;

    const render = (nextItems, nextVal) => {
      wrap.innerHTML = "";
      const list = nextItems || items;
      if (nextVal != null) currentValue = String(nextVal);
      let found = list.find((i) => String(i.value) === currentValue);
      if (!found && list.length > 0) {
        found = list[0];
        currentValue = String(found.value);
      }
      currentLabel = found ? (found.fullLabel || found.label) : currentValue;

      for (const item of list) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = btnClass;
        b.dataset.value = String(item.value);
        b.textContent = item.label;
        if (item.fullLabel) b.title = item.fullLabel;
        const active = String(item.value) === currentValue;
        b.classList.toggle("rt-active", active);
        b.setAttribute("aria-pressed", String(active));
        b.addEventListener("click", (e) => {
          if (!e.isTrusted || b.disabled) return;
          currentValue = String(item.value);
          currentLabel = item.fullLabel || item.label;
          wrap.querySelectorAll("button").forEach((el) => {
            const isAct = el.dataset.value === currentValue;
            el.classList.toggle("rt-active", isAct);
            el.setAttribute("aria-pressed", String(isAct));
          });
          if (onChange) onChange(currentValue, currentLabel);
        });
        wrap.appendChild(b);
      }
    };

    render(items, currentValue);

    return {
      el: wrap,
      getValue: () => currentValue,
      getLabel: () => currentLabel,
      setItems: (nextItems, nextVal) => render(nextItems, nextVal),
      setDisabled: (disabled) => {
        wrap.querySelectorAll("button").forEach((el) => {
          el.disabled = !!disabled;
        });
      },
    };
  }

  function openDropdownFor(mediaId, anchorEl) {
    closeDropdown();
    if (!dropdownLayer) return;

    if (mediaId === HEADLESS_ID) {
      syncHeadlessTrackState();
    }
    const defaultTab = isAudioOnlyContext(mediaId) ? "audio" : "video";
    const resolved = resolveCandidates(mediaId);

    const dd = document.createElement("div");
    dd.className = "rt-dropdown";
    dd.addEventListener("click", (e) => e.stopPropagation());
    dd.addEventListener("mousedown", (e) => e.stopPropagation());

    const inner = document.createElement("div");
    inner.className = "rt-dd-inner";
    dd.appendChild(inner);

    // Header
    const header = document.createElement("div");
    header.className = "rt-dd-header";

    const hIcon = document.createElement("img");
    hIcon.className = "rt-dd-icon";
    hIcon.src = ICON_URL;
    hIcon.alt = "";

    const titleWrap = document.createElement("div");
    titleWrap.className = "rt-dd-title-wrap";
    const titleEl = document.createElement("div");
    titleEl.className = "rt-dd-title";
    titleEl.textContent = resolved.titleHint;
    titleEl.title = resolved.titleHint;
    const statusEl = document.createElement("div");
    statusEl.className = "rt-dd-status";
    statusEl.textContent = "Ready";
    titleWrap.appendChild(titleEl);
    titleWrap.appendChild(statusEl);

    const reprobeBtn = document.createElement("button");
    reprobeBtn.type = "button";
    reprobeBtn.className = "rt-icon-btn";
    reprobeBtn.title = "Re-probe media";
    reprobeBtn.innerHTML = '<span class="rt-spin-glyph">↻</span>';

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "rt-icon-btn";
    closeBtn.title = "Close";
    closeBtn.textContent = "×";

    header.appendChild(hIcon);
    header.appendChild(titleWrap);
    header.appendChild(reprobeBtn);
    header.appendChild(closeBtn);
    inner.appendChild(header);

    // Optional Stream Switcher
    const streamWrap = document.createElement("div");
    streamWrap.className = "rt-stream-wrap rt-hidden";
    const streamLabel = document.createElement("label");
    streamLabel.className = "rt-field-label";
    streamLabel.textContent = "Detected stream";
    const streamSelect = document.createElement("select");
    streamSelect.className = "rt-select";
    streamWrap.appendChild(streamLabel);
    streamWrap.appendChild(streamSelect);
    inner.appendChild(streamWrap);

    // 3 Tabs
    const tabsBar = document.createElement("div");
    tabsBar.className = "rt-tabs";
    const tabBtns = {};
    for (const [key, label] of [
      ["video", "Video"],
      ["audio", "Audio"],
      ["subs", "Subs"],
    ]) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "rt-tab-btn";
      b.textContent = label;
      b.dataset.tab = key;
      tabsBar.appendChild(b);
      tabBtns[key] = b;
    }
    inner.appendChild(tabsBar);

    // VIDEO Panel (1-click chips)
    const videoPanel = document.createElement("div");
    videoPanel.className = "rt-panel";

    const vqLabel = document.createElement("span");
    vqLabel.className = "rt-field-label";
    vqLabel.textContent = "Quality";
    const videoQualityPicker = buildChipSelector(
      [{ value: "best", label: "Best", fullLabel: "Best available" }],
      "best",
      null
    );

    const vfLabel = document.createElement("span");
    vfLabel.className = "rt-field-label";
    vfLabel.textContent = "Format";
    const downloadVideoBtn = document.createElement("button");
    downloadVideoBtn.type = "button";
    downloadVideoBtn.className = "rt-btn rt-primary";
    const syncVideoBtnLabel = (fmt) => {
      downloadVideoBtn.textContent = `Download ${(fmt || "mp4").toUpperCase()}`;
    };
    const videoFormatPicker = buildChipSelector(
      VIDEO_FORMATS,
      settings.defaultVideoFormat,
      (val) => syncVideoBtnLabel(val),
      { segmented: true }
    );
    syncVideoBtnLabel(videoFormatPicker.getValue());

    videoPanel.appendChild(vqLabel);
    videoPanel.appendChild(videoQualityPicker.el);
    videoPanel.appendChild(vfLabel);
    videoPanel.appendChild(videoFormatPicker.el);
    videoPanel.appendChild(downloadVideoBtn);
    inner.appendChild(videoPanel);

    // AUDIO Panel (1-click chips)
    const audioPanel = document.createElement("div");
    audioPanel.className = "rt-panel";

    const afLabel = document.createElement("span");
    afLabel.className = "rt-field-label";
    afLabel.textContent = "Format";
    const aqLabel = document.createElement("span");
    aqLabel.className = "rt-field-label";
    aqLabel.textContent = "Bitrate";

    const audioQualityPicker = buildChipSelector(
      AUDIO_QUALITIES,
      settings.defaultAudioQuality,
      null
    );

    const downloadAudioBtn = document.createElement("button");
    downloadAudioBtn.type = "button";
    downloadAudioBtn.className = "rt-btn rt-primary";

    const syncAudioState = (fmt) => {
      const isWav = fmt === "wav";
      audioQualityPicker.setDisabled(isWav);
      aqLabel.textContent = isWav ? "Bitrate (Lossless WAV)" : "Bitrate";
      downloadAudioBtn.textContent = `Download ${(fmt || "mp3").toUpperCase()}`;
    };
    const audioFormatPicker = buildChipSelector(
      AUDIO_FORMATS,
      settings.defaultAudioFormat,
      (val) => syncAudioState(val),
      { segmented: true }
    );
    syncAudioState(audioFormatPicker.getValue());

    audioPanel.appendChild(afLabel);
    audioPanel.appendChild(audioFormatPicker.el);
    audioPanel.appendChild(aqLabel);
    audioPanel.appendChild(audioQualityPicker.el);
    audioPanel.appendChild(downloadAudioBtn);
    inner.appendChild(audioPanel);

    // SUBS Panel (clean select for language list + segmented format)
    const subsPanel = document.createElement("div");
    subsPanel.className = "rt-panel";

    const slLabel = document.createElement("label");
    slLabel.className = "rt-field-label";
    slLabel.textContent = "Subtitle track";
    const subTrackSelect = document.createElement("select");
    subTrackSelect.className = "rt-select";

    const sfLabel = document.createElement("span");
    sfLabel.className = "rt-field-label";
    sfLabel.textContent = "Format";
    const downloadSubBtn = document.createElement("button");
    downloadSubBtn.type = "button";
    downloadSubBtn.className = "rt-btn rt-primary";
    const syncSubBtnLabel = (fmt) => {
      downloadSubBtn.textContent = `Download ${(fmt || "srt").toUpperCase()}`;
    };
    const subFormatPicker = buildChipSelector(
      SUB_FORMATS,
      settings.defaultSubFormat,
      (val) => syncSubBtnLabel(val),
      { segmented: true }
    );
    syncSubBtnLabel(subFormatPicker.getValue());

    subsPanel.appendChild(slLabel);
    subsPanel.appendChild(subTrackSelect);
    subsPanel.appendChild(sfLabel);
    subsPanel.appendChild(subFormatPicker.el);
    subsPanel.appendChild(downloadSubBtn);
    inner.appendChild(subsPanel);

    // Footer
    const footer = document.createElement("div");
    footer.className = "rt-dd-footer";

    const hideSiteBtn = document.createElement("button");
    hideSiteBtn.type = "button";
    hideSiteBtn.className = "rt-link-btn";
    hideSiteBtn.textContent = "Hide on this site";

    const settingsBtn = document.createElement("button");
    settingsBtn.type = "button";
    settingsBtn.className = "rt-link-btn";
    settingsBtn.textContent = "Settings";

    footer.appendChild(hideSiteBtn);
    footer.appendChild(settingsBtn);
    inner.appendChild(footer);

    dropdownLayer.appendChild(dd);

    openDropdown = {
      mediaId,
      anchorEl,
      el: dd,
      tab: defaultTab,
      userPickedTab: false,
      subTracks: [],
      refs: {
        titleEl,
        statusEl,
        reprobeBtn,
        streamWrap,
        streamSelect,
        tabBtns,
        videoPanel,
        audioPanel,
        subsPanel,
        videoQualityPicker,
        videoFormatPicker,
        downloadVideoBtn,
        audioFormatPicker,
        audioQualityPicker,
        downloadAudioBtn,
        subTrackSelect,
        subFormatPicker,
        downloadSubBtn,
      },
    };

    const setActiveTab = (tabName, byUser) => {
      if (!openDropdown) return;
      openDropdown.tab = tabName;
      if (byUser) openDropdown.userPickedTab = true;
      for (const [k, b] of Object.entries(tabBtns)) {
        b.classList.toggle("rt-active", k === tabName);
      }
      videoPanel.classList.toggle("rt-hidden", tabName !== "video");
      audioPanel.classList.toggle("rt-hidden", tabName !== "audio");
      subsPanel.classList.toggle("rt-hidden", tabName !== "subs");
      positionOpenDropdown();
    };

    for (const [k, b] of Object.entries(tabBtns)) {
      b.addEventListener("click", (e) => {
        if (!e.isTrusted) return;
        setActiveTab(k, true);
      });
    }

    closeBtn.addEventListener("click", (e) => {
      if (!e.isTrusted) return;
      closeDropdown();
    });
    reprobeBtn.addEventListener("click", (e) => {
      if (!e.isTrusted) return;
      requestProbeForMedia(mediaId, true);
    });

    streamSelect.addEventListener("change", (e) => {
      if (!e.isTrusted) return;
      const val = streamSelect.value || null;
      if (mediaId === HEADLESS_ID) {
        headlessSelectedStreamUrl = val;
        headlessProbeState = { loading: false, url: null, result: null };
      } else {
        const entry = trackedMedia.get(mediaId);
        if (entry) {
          entry.selectedStreamUrl = val;
          entry.probeState = { loading: false, url: null, result: null };
        }
      }
      requestProbeForMedia(mediaId, false);
    });

    downloadVideoBtn.addEventListener("click", (e) => {
      if (!e.isTrusted) return;
      startDownloadFromDropdown("video");
    });
    downloadAudioBtn.addEventListener("click", (e) => {
      if (!e.isTrusted) return;
      startDownloadFromDropdown("audio");
    });
    downloadSubBtn.addEventListener("click", (e) => {
      if (!e.isTrusted) return;
      startDownloadFromDropdown("subs");
    });

    hideSiteBtn.addEventListener("click", async (e) => {
      if (!e.isTrusted) return;
      const host = getEffectiveHostname();
      closeDropdown();
      if (host) {
        await sendRuntimeMessage({ cmd: "exclude_domain", hostname: host });
      }
    });

    settingsBtn.addEventListener("click", (e) => {
      if (!e.isTrusted) return;
      sendRuntimeMessage({ cmd: "open_options" });
    });

    setActiveTab(defaultTab, false);
    refreshDropdownDynamicLists();
    applyProbeResultToDropdown();

    if (mediaId === HEADLESS_ID) {
      updateHeadlessDock();
    } else {
      const entry = trackedMedia.get(mediaId);
      if (entry && entry.btnEl) entry.btnEl.classList.add("rt-open");
      scheduleReposition();
    }

    positionOpenDropdown();
    requestProbeForMedia(mediaId, false);
  }

  function refreshDropdownDynamicLists() {
    if (!openDropdown) return;
    const { mediaId, refs } = openDropdown;

    // 1. Stream switcher (only when 2+ distinct media streams exist)
    const streams = getAvailableMediaStreamsForSwitcher(mediaId);
    if (streams.length >= 2) {
      refs.streamWrap.classList.remove("rt-hidden");
      const currentSelected =
        mediaId === HEADLESS_ID
          ? headlessSelectedStreamUrl
          : trackedMedia.get(mediaId)?.selectedStreamUrl || "";

      refs.streamSelect.innerHTML = "";
      const autoOpt = document.createElement("option");
      autoOpt.value = "";
      autoOpt.textContent = "Auto (recommended)";
      refs.streamSelect.appendChild(autoOpt);

      for (const s of streams) {
        const opt = document.createElement("option");
        opt.value = s.url;
        opt.textContent = s.label;
        if (currentSelected && currentSelected === s.url) {
          opt.selected = true;
        }
        refs.streamSelect.appendChild(opt);
      }
    } else {
      refs.streamWrap.classList.add("rt-hidden");
    }

    // 2. Subtitle tracks (DOM <track> + sniffed + yt-dlp probed)
    populateSubtitleSelect();
  }

  function populateSubtitleSelect() {
    if (!openDropdown) return;
    const { mediaId, refs } = openDropdown;
    const combined = [];
    const seenUrls = new Set();
    const seenYtdlp = new Set();

    // DOM <track> elements
    if (mediaId !== HEADLESS_ID) {
      const entry = trackedMedia.get(mediaId);
      if (entry && entry.el) {
        for (const t of collectDomTracks(entry.el)) {
          if (seenUrls.has(t.url)) continue;
          seenUrls.add(t.url);
          combined.push({
            ...t,
            display: `${t.name} [Page]`,
          });
        }
      }
    }

    // Network-sniffed subtitles
    for (const s of collectSniffedSubtitles()) {
      if (seenUrls.has(s.url)) continue;
      seenUrls.add(s.url);
      combined.push({
        ...s,
        display: `${s.name} [Sniffed]`,
      });
    }

    // yt-dlp probed subtitles
    const stateObj = getProbeStateObj(mediaId);
    const probedSubs = stateObj?.result?.info?.subtitles || [];
    for (const s of probedSubs) {
      const key = `${s.lang}|${!!s.auto}`;
      if (seenYtdlp.has(key)) continue;
      seenYtdlp.add(key);
      combined.push({
        lang: s.lang,
        auto: !!s.auto,
        name: s.name || formatLangName(s.lang),
        source: "ytdlp",
        downloadKind: "subtitle",
        display: `${s.name || formatLangName(s.lang)}${s.auto ? " (auto)" : ""}`,
      });
    }

    openDropdown.subTracks = combined;
    refs.subTrackSelect.innerHTML = "";
    if (combined.length === 0) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = stateObj && stateObj.loading ? "Probing subtitles…" : "No subtitles found";
      refs.subTrackSelect.appendChild(opt);
      refs.downloadSubBtn.disabled = true;
    } else {
      combined.forEach((t, idx) => {
        const opt = document.createElement("option");
        opt.value = String(idx);
        opt.textContent = t.display;
        refs.subTrackSelect.appendChild(opt);
      });
      refs.downloadSubBtn.disabled = false;
    }
  }

  function updateDropdownProbeStatus() {
    if (!openDropdown) return;
    const { mediaId, refs } = openDropdown;
    const stateObj = getProbeStateObj(mediaId);
    if (!stateObj) return;

    refs.reprobeBtn.classList.toggle("rt-spinning", !!stateObj.loading);
    refs.reprobeBtn.disabled = !!stateObj.loading;

    if (stateObj.loading) {
      refs.statusEl.className = "rt-dd-status";
      refs.statusEl.textContent = "PROBING STREAM…";
      return;
    }

    const res = stateObj.result;
    if (!res) {
      refs.statusEl.className = "rt-dd-status";
      refs.statusEl.textContent = "READY";
      return;
    }

    if (res.ok && res.info) {
      const bits = [];
      if (res.info.duration_string) bits.push(res.info.duration_string);
      if (res.info.extractor) bits.push(res.info.extractor);
      refs.statusEl.className = "rt-dd-status rt-ok";
      refs.statusEl.textContent = bits.join(" · ") || "PROBED OK";
    } else {
      refs.statusEl.className = "rt-dd-status rt-err";
      refs.statusEl.textContent = "DIRECT MODE (PROBE FAILED)";
    }
  }

  function applyProbeResultToDropdown() {
    if (!openDropdown) return;
    const { mediaId, refs } = openDropdown;
    const stateObj = getProbeStateObj(mediaId);
    const info = stateObj?.result?.ok ? stateObj.result.info : null;

    if (info && info.title) {
      refs.titleEl.textContent = info.title;
      refs.titleEl.title = info.title;
    }

    // Populate video qualities (always include Best available + probed heights)
    const heights = Array.isArray(info?.video_heights)
      ? info.video_heights
          .map((n) => Number(n))
          .filter((n) => Number.isFinite(n) && n > 0)
          .sort((a, b) => b - a)
      : [];

    const qualityOptions = [{ value: "best", label: "Best", fullLabel: "Best available" }];
    const seenH = new Set();
    for (const h of heights) {
      if (seenH.has(h)) continue;
      seenH.add(h);
      const chipLbl = h >= 2160 ? "4K" : `${h}p`;
      const suffix = h >= 2160 ? " (4K)" : h >= 1440 ? " (2K)" : "";
      qualityOptions.push({ value: String(h), label: chipLbl, fullLabel: `${h}p${suffix}` });
    }

    let preferredQ = settings.defaultVideoQuality || "best";
    if (preferredQ !== "best" && heights.length > 0 && !seenH.has(Number(preferredQ))) {
      const targetNum = Number(preferredQ);
      const lower = heights.find((h) => h <= targetNum);
      preferredQ = lower ? String(lower) : "best";
    } else if (preferredQ !== "best" && heights.length === 0) {
      preferredQ = "best";
    }
    refs.videoQualityPicker.setItems(qualityOptions, preferredQ);

    // Auto-switch to AUDIO tab if probe confirmed audio-only and user hasn't clicked a tab yet
    if (
      !openDropdown.userPickedTab &&
      info &&
      info.has_video === false &&
      info.has_audio === true &&
      openDropdown.tab !== "audio"
    ) {
      openDropdown.tab = "audio";
      for (const [k, b] of Object.entries(refs.tabBtns)) {
        b.classList.toggle("rt-active", k === "audio");
      }
      refs.videoPanel.classList.add("rt-hidden");
      refs.audioPanel.classList.remove("rt-hidden");
      refs.subsPanel.classList.add("rt-hidden");
    }

    populateSubtitleSelect();
    updateDropdownProbeStatus();
    positionOpenDropdown();
  }

  /* ---------------------------------------------------------------- */
  /* Starting Downloads & Mini Progress Bar Popup                      */
  /* ---------------------------------------------------------------- */
  function startDownloadFromDropdown(tabKind) {
    if (!openDropdown) return;
    const { mediaId, refs, subTracks } = openDropdown;
    const resolved = resolveCandidates(mediaId);
    const stateObj = getProbeStateObj(mediaId);
    const probedUrl =
      stateObj?.result?.ok && stateObj.result.resolvedUrl
        ? stateObj.result.resolvedUrl
        : resolved.url;
    const titleHint =
      (stateObj?.result?.ok && stateObj.result.info && stateObj.result.info.title) ||
      resolved.titleHint;

    const jobId = uid();
    let payload = null;
    let badgeLabel = "";

    if (tabKind === "video") {
      const qVal = refs.videoQualityPicker.getValue() || "best";
      const qLabel = refs.videoQualityPicker.getLabel() || "Best";
      const vFmt = refs.videoFormatPicker.getValue() || settings.defaultVideoFormat || "mp4";
      badgeLabel = `VIDEO ${vFmt.toUpperCase()}`;
      payload = {
        cmd: "start_media_download",
        id: jobId,
        mediaId,
        downloadKind: "video",
        url: probedUrl,
        titleHint,
        httpHeaders: resolved.httpHeaders,
        height: qVal === "best" ? "best" : Number(qVal),
        heightLabel: qLabel,
        videoFormat: vFmt,
      };
    } else if (tabKind === "audio") {
      const aFmt = refs.audioFormatPicker.getValue() || settings.defaultAudioFormat || "mp3";
      const aQual = refs.audioQualityPicker.getValue() || settings.defaultAudioQuality || "best";
      badgeLabel = `AUDIO ${aFmt.toUpperCase()}`;
      payload = {
        cmd: "start_media_download",
        id: jobId,
        mediaId,
        downloadKind: "audio",
        url: probedUrl,
        titleHint,
        httpHeaders: resolved.httpHeaders,
        format: aFmt,
        quality: aQual,
      };
    } else if (tabKind === "subs") {
      const idx = Number(refs.subTrackSelect.value);
      const track = Number.isInteger(idx) ? subTracks[idx] : null;
      if (!track) return;
      const sFmt = refs.subFormatPicker.getValue() || settings.defaultSubFormat || "srt";
      badgeLabel = `SUBS ${sFmt.toUpperCase()}`;

      if (track.downloadKind === "direct_subtitle") {
        payload = {
          cmd: "start_media_download",
          id: jobId,
          mediaId,
          downloadKind: "direct_subtitle",
          url: track.url,
          titleHint,
          httpHeaders: track.httpHeaders || resolved.httpHeaders,
          lang: track.lang || "und",
          subFormat: sFmt,
        };
      } else {
        payload = {
          cmd: "start_media_download",
          id: jobId,
          mediaId,
          downloadKind: "subtitle",
          url: probedUrl,
          titleHint,
          httpHeaders: resolved.httpHeaders,
          lang: track.lang,
          auto: !!track.auto,
          subFormat: sFmt,
        };
      }
    }

    if (!payload) return;

    closeDropdown();
    upsertJobProgressCard({
      jobId,
      mediaId,
      badge: badgeLabel,
      stage: "STARTING",
      percent: 0,
      speed: "",
      eta: null,
      status: "running",
    });

    sendRuntimeMessage(payload).then((res) => {
      if (!res || res.ok === false) {
        handleJobUpdate({
          jobId,
          mediaId,
          type: "error",
          data: { message: (res && res.error) || "Could not start download (check native bridge)" },
        });
        return;
      }
      if (res.jobId && res.jobId !== jobId && activeJobs.has(jobId)) {
        const existing = activeJobs.get(jobId);
        activeJobs.delete(jobId);
        existing.jobId = res.jobId;
        activeJobs.set(res.jobId, existing);
      }
    });
  }

  function ensureProgressStack(mediaId) {
    if (!progressLayer) return null;
    let stack = progressStacks.get(mediaId);
    if (stack && stack.isConnected) return stack;

    stack = document.createElement("div");
    stack.className = "rt-progress-stack";
    stack.dataset.mediaId = mediaId;
    progressLayer.appendChild(stack);
    progressStacks.set(mediaId, stack);
    return stack;
  }

  function removeJobCard(jobId) {
    const job = activeJobs.get(jobId);
    if (!job) return;
    if (job.dismissTimer) {
      clearTimeout(job.dismissTimer);
      job.dismissTimer = null;
    }
    const mediaId = job.mediaId;
    if (job.cardEl) {
      job.cardEl.remove();
      job.cardEl = null;
    }
    activeJobs.delete(jobId);

    const stack = progressStacks.get(mediaId);
    if (stack && stack.childElementCount === 0) {
      stack.remove();
      progressStacks.delete(mediaId);
    } else if (stack) {
      positionProgressStack(mediaId);
    }
    maybeSuspendIdleUiListeners();
  }

  function scheduleJobAutoDismiss(job, delayMs) {
    if (job.dismissTimer) clearTimeout(job.dismissTimer);
    job.dismissRemainingMs = delayMs;
    if (job.hovered) return;
    job.dismissTimer = setTimeout(() => {
      removeJobCard(job.jobId);
    }, delayMs);
  }

  function badgeFromJobKind(kind) {
    const k = String(kind || "").toLowerCase();
    if (k.includes("audio")) return "AUDIO";
    if (k.includes("sub")) return "SUBS";
    if (k.includes("video")) return "VIDEO";
    return "MEDIA";
  }

  function upsertJobProgressCard(init) {
    if (!isActive) return null;
    ensureUiMounted();
    if (!progressLayer) return null;
    const mediaId = init.mediaId || HEADLESS_ID;
    let job = activeJobs.get(init.jobId);

    if (!job) {
      const stack = ensureProgressStack(mediaId);
      if (!stack) return null;

      const card = document.createElement("div");
      card.className = "rt-progress-card";

      const top = document.createElement("div");
      top.className = "rt-prog-top";

      const left = document.createElement("div");
      left.className = "rt-prog-left";
      const badgeEl = document.createElement("span");
      badgeEl.className = "rt-prog-badge";
      badgeEl.textContent = init.badge || badgeFromJobKind(init.kind);
      const stageEl = document.createElement("span");
      stageEl.className = "rt-prog-stage";
      stageEl.textContent = (init.stage || "WORKING").toUpperCase();
      left.appendChild(badgeEl);
      left.appendChild(stageEl);

      const right = document.createElement("div");
      right.className = "rt-prog-right";
      const pctEl = document.createElement("span");
      pctEl.className = "rt-prog-pct";
      pctEl.textContent = "0.0%";
      const actionBtn = document.createElement("button");
      actionBtn.type = "button";
      actionBtn.className = "rt-mini-action";
      actionBtn.title = "Stop download";
      actionBtn.textContent = "■";
      right.appendChild(pctEl);
      right.appendChild(actionBtn);

      top.appendChild(left);
      top.appendChild(right);

      const bar = document.createElement("div");
      bar.className = "rt-seg-bar";
      const fill = document.createElement("div");
      fill.className = "rt-seg-fill";
      bar.appendChild(fill);

      const sub = document.createElement("div");
      sub.className = "rt-prog-sub";
      const speedEl = document.createElement("span");
      const etaEl = document.createElement("span");
      sub.appendChild(speedEl);
      sub.appendChild(etaEl);

      const msgEl = document.createElement("div");
      msgEl.className = "rt-prog-msg rt-hidden";

      const hintEl = document.createElement("div");
      hintEl.className = "rt-prog-hint rt-hidden";

      card.appendChild(top);
      card.appendChild(bar);
      card.appendChild(sub);
      card.appendChild(msgEl);
      card.appendChild(hintEl);
      stack.appendChild(card);

      job = {
        jobId: init.jobId,
        mediaId,
        badge: badgeEl.textContent,
        status: init.status || "running",
        hovered: false,
        dismissTimer: null,
        dismissRemainingMs: 0,
        cardEl: card,
        refs: { badgeEl, stageEl, pctEl, actionBtn, bar, fill, sub, speedEl, etaEl, msgEl, hintEl },
      };

      card.addEventListener("mouseenter", () => {
        job.hovered = true;
        if (job.dismissTimer) {
          clearTimeout(job.dismissTimer);
          job.dismissTimer = null;
        }
      });
      card.addEventListener("mouseleave", () => {
        job.hovered = false;
        if (job.dismissRemainingMs > 0 && job.status !== "running") {
          scheduleJobAutoDismiss(job, job.dismissRemainingMs);
        }
      });

      actionBtn.addEventListener("click", (e) => {
        if (!e.isTrusted) return;
        e.stopPropagation();
        if (job.status === "running") {
          job.refs.stageEl.textContent = "STOPPING…";
          actionBtn.disabled = true;
          sendRuntimeMessage({ cmd: "cancel_media_job", jobId: job.jobId });
        } else {
          removeJobCard(job.jobId);
        }
      });

      activeJobs.set(init.jobId, job);
      positionProgressStack(mediaId);
    }

    return job;
  }

  function handleJobUpdate(msg) {
    if (!isActive || !msg || !msg.jobId) return;
    const jobId = msg.jobId;
    const mediaId = msg.mediaId || activeJobs.get(jobId)?.mediaId || HEADLESS_ID;
    const type = msg.type;
    const data = msg.data || {};

    const job = upsertJobProgressCard({
      jobId,
      mediaId,
      badge: activeJobs.get(jobId)?.badge || badgeFromJobKind(data.kind || data.downloadKind),
      stage: data.stage || type,
      status: type === "progress" ? "running" : type,
    });
    if (!job) return;

    const r = job.refs;

    if (type === "progress") {
      job.status = "running";
      const stopping = data.stage === "stopping";
      const stageText = stopping ? "STOPPING…" : (data.stage || data.status || "DOWNLOADING").toUpperCase();
      r.stageEl.textContent = stageText;

      if (typeof data.percent === "number" && Number.isFinite(data.percent)) {
        const clamped = Math.max(0, Math.min(100, data.percent));
        r.pctEl.textContent = `${clamped.toFixed(1)}%`;
        r.fill.style.width = `${clamped}%`;
      }
      r.speedEl.textContent = !stopping && data.speed ? `SPD ${data.speed}` : "";
      const etaText = !stopping ? formatEta(data.eta) : "";
      r.etaEl.textContent = etaText ? `ETA ${etaText}` : "";
    } else if (type === "finished") {
      job.status = "finished";
      job.cardEl.classList.remove("rt-error");
      job.cardEl.classList.add("rt-done");
      r.stageEl.textContent = "SAVED";
      r.pctEl.textContent = "100%";
      r.fill.style.width = "100%";
      r.sub.classList.add("rt-hidden");

      const fname = basenameFromPath(data.filepath || data.filename || data.message || "Download complete");
      r.msgEl.textContent = `✔ SAVED: ${fname}`;
      r.msgEl.classList.remove("rt-hidden");

      r.actionBtn.disabled = false;
      r.actionBtn.className = "rt-mini-action rt-close";
      r.actionBtn.title = "Close";
      r.actionBtn.textContent = "×";

      scheduleJobAutoDismiss(job, 6000);
    } else if (type === "cancelled") {
      job.status = "cancelled";
      r.stageEl.textContent = "STOPPED";
      r.sub.classList.add("rt-hidden");
      r.msgEl.textContent = `⏹ ${data.message || "Cancelled"}`;
      r.msgEl.classList.remove("rt-hidden");

      r.actionBtn.disabled = false;
      r.actionBtn.className = "rt-mini-action rt-close";
      r.actionBtn.title = "Close";
      r.actionBtn.textContent = "×";

      scheduleJobAutoDismiss(job, 2500);
    } else if (type === "error") {
      job.status = "error";
      job.cardEl.classList.remove("rt-done");
      job.cardEl.classList.add("rt-error");
      r.stageEl.textContent = "ERROR";
      r.sub.classList.add("rt-hidden");

      const errMsg = String(data.message || data.error || "Download failed").trim();
      const shortErr = errMsg.length > 140 ? errMsg.slice(0, 137) + "..." : errMsg;
      r.msgEl.textContent = shortErr;
      r.msgEl.classList.remove("rt-hidden");

      if (/\b(401|403)\b|forbidden|unauthorized|sign in|login|cookie/i.test(errMsg)) {
        r.hintEl.innerHTML = "";
        const span = document.createElement("span");
        span.textContent = "Protected stream? Try enabling browser cookies in ";
        const link = document.createElement("button");
        link.type = "button";
        link.textContent = "⚙ Settings";
        link.addEventListener("click", (e) => {
          if (!e.isTrusted) return;
          e.stopPropagation();
          sendRuntimeMessage({ cmd: "open_options" });
        });
        r.hintEl.appendChild(span);
        r.hintEl.appendChild(link);
        r.hintEl.classList.remove("rt-hidden");
      }

      r.actionBtn.disabled = false;
      r.actionBtn.className = "rt-mini-action rt-close";
      r.actionBtn.title = "Close";
      r.actionBtn.textContent = "×";
    }

    positionProgressStack(mediaId);
  }

  function restoreActiveJobsFromFrame(rawJobs) {
    if (!rawJobs) return;
    const list = Array.isArray(rawJobs) ? rawJobs : Object.values(rawJobs);
    for (const j of list) {
      const jid = j && (j.id || j.jobId);
      if (!jid) continue;
      if (j.status === "finished" || j.status === "cancelled" || j.status === "error") continue;
      const targetMediaId = j.mediaId && trackedMedia.has(j.mediaId) ? j.mediaId : HEADLESS_ID;
      upsertJobProgressCard({
        jobId: jid,
        mediaId: targetMediaId,
        badge: badgeFromJobKind(j.kind || j.downloadKind),
        stage: (j.progress && j.progress.stage) || "DOWNLOADING",
        status: "running",
      });
      if (j.progress) {
        handleJobUpdate({
          jobId: jid,
          mediaId: targetMediaId,
          type: "progress",
          data: j.progress,
        });
      }
    }
  }

  /* ---------------------------------------------------------------- */
  /* Event Listeners (DOM, Window, Runtime, Storage)                   */
  /* ---------------------------------------------------------------- */
  function onDocPlay(e) {
    if (!isActive) return;
    if (e.target instanceof HTMLMediaElement) {
      handleDomMediaPlayback(e.target, false);
    }
  }

  function onDocPauseOrEnded(e) {
    if (!isActive) return;
    const el = e.target;
    if (!(el instanceof HTMLMediaElement)) return;
    const hiddenKey = hiddenElementToKey.get(el);
    if (hiddenKey && headlessSources.has(hiddenKey)) {
      const hs = headlessSources.get(hiddenKey);
      hs.playing = false;
      updateHeadlessDock();
    }
  }

  function onDocLoadedMetadata(e) {
    if (!isActive) return;
    if (e.target instanceof HTMLMediaElement) {
      handleDomMediaMetadata(e.target);
    }
  }

  function onDocEmptied(e) {
    if (!isActive) return;
    if (e.target instanceof HTMLMediaElement) {
      handleDomMediaEmptied(e.target);
    }
  }

  function handleDetachedMediaPayload(data) {
    if (!data || typeof data !== "object") return;
    if (data.__retrotube !== true || data.type !== "detached_media") return;

    if (typeof data.id !== "string") return;
    const id = data.id.trim();
    if (!id || id.length > 64) return;

    if (typeof data.event !== "string") return;
    const evt = data.event;
    if (evt !== "play" && evt !== "pause" && evt !== "ended") return;

    if (typeof data.tagName !== "string") return;
    const tagName = data.tagName.trim().toLowerCase();
    if (tagName !== "audio" && tagName !== "video") return;

    let src = "";
    if (data.src !== undefined && data.src !== null && data.src !== "") {
      if (typeof data.src !== "string" || data.src.length > 4096) return;
      const trimmedSrc = data.src.trim();
      if (trimmedSrc !== "") {
        if (!isHttpUrl(trimmedSrc)) return;
        const abs = toAbsoluteHttpUrl(trimmedSrc);
        if (!abs) return;
        src = abs;
      }
    }

    let duration = null;
    if (data.duration !== undefined && data.duration !== null) {
      if (
        typeof data.duration !== "number" ||
        !Number.isFinite(data.duration) ||
        data.duration < 0
      ) {
        return;
      }
      duration = data.duration;
    }

    const prev = headlessSources.get(id);
    // Ignore pause/ended for unknown IDs so stale/spoofed messages never mount UI.
    if (evt !== "play" && !prev) return;

    const resolvedSrc = src || (prev ? prev.url : "");
    const resolvedDuration = duration !== null ? duration : (prev ? prev.duration : null);
    const playing = evt === "play";

    // Strictly state/UI updates only — detached_media NEVER auto-triggers
    // probe_media or start_media_download without an explicit trusted click.
    setHeadlessSource(id, {
      id,
      kind: "detached",
      tagName,
      url: resolvedSrc,
      duration: resolvedDuration,
      playing,
      lastSeen: Date.now(),
    });

    if (playing) {
      ensureUiMounted();
      syncHeadlessTrackState();
    }
    if (uiMounted) {
      updateHeadlessDock();
      if (openDropdown && openDropdown.mediaId === HEADLESS_ID) {
        refreshDropdownDynamicLists();
      }
    }
  }

  function onWindowMessage(e) {
    if (!isActive) return;
    if (e.source !== window) return;
    if (location.origin !== "null" && e.origin !== location.origin) return;
    handleDetachedMediaPayload(e.data);
  }

  function onDetachedCustomEvent(e) {
    if (!isActive || location.origin !== "null") return;
    handleDetachedMediaPayload(e && e.detail);
  }

  function onPointerMove(e) {
    lastPointerX = e.clientX;
    lastPointerY = e.clientY;
    if (isActive && settings.visibilityMode === "hover" && trackedMedia.size > 0) {
      scheduleReposition();
    }
  }

  function onDocClickOutside(e) {
    if (!openDropdown) return;
    // With a closed Shadow DOM, events originating inside the shadow tree are
    // retargeted to hostEl (and composedPath includes hostEl).
    const path = typeof e.composedPath === "function" ? e.composedPath() : [];
    if (hostEl && (e.target === hostEl || path.includes(hostEl))) return;
    closeDropdown();
  }

  function onKeyDown(e) {
    if (e.key === "Escape" && openDropdown) {
      closeDropdown();
    }
  }

  function attachDiscoveryListeners() {
    if (discoveryListenersAttached) return;
    discoveryListenersAttached = true;
    document.addEventListener("play", onDocPlay, true);
    document.addEventListener("playing", onDocPlay, true);
    document.addEventListener("pause", onDocPauseOrEnded, true);
    document.addEventListener("ended", onDocPauseOrEnded, true);
    document.addEventListener("loadedmetadata", onDocLoadedMetadata, true);
    document.addEventListener("emptied", onDocEmptied, true);
    window.addEventListener("message", onWindowMessage);
    if (location.origin === "null") {
      document.addEventListener(DETACHED_EVENT_NAME, onDetachedCustomEvent);
    }
  }

  function detachDiscoveryListeners() {
    if (!discoveryListenersAttached) return;
    discoveryListenersAttached = false;
    document.removeEventListener("play", onDocPlay, true);
    document.removeEventListener("playing", onDocPlay, true);
    document.removeEventListener("pause", onDocPauseOrEnded, true);
    document.removeEventListener("ended", onDocPauseOrEnded, true);
    document.removeEventListener("loadedmetadata", onDocLoadedMetadata, true);
    document.removeEventListener("emptied", onDocEmptied, true);
    window.removeEventListener("message", onWindowMessage);
    document.removeEventListener(DETACHED_EVENT_NAME, onDetachedCustomEvent);
  }

  function attachHeavyUiListeners() {
    if (heavyListenersAttached) return;
    heavyListenersAttached = true;
    document.addEventListener("pointermove", onPointerMove, { passive: true });
    document.addEventListener("mousedown", onDocClickOutside, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("fullscreenchange", reparentOverlayHost, true);
    document.addEventListener("webkitfullscreenchange", reparentOverlayHost, true);
    window.addEventListener("scroll", scheduleReposition, { passive: true, capture: true });
    window.addEventListener("resize", scheduleReposition, { passive: true });

    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => scheduleReposition());
      for (const entry of trackedMedia.values()) {
        if (entry.el && entry.el.isConnected) {
          try { resizeObserver.observe(entry.el); } catch (_) {}
        }
      }
    }
    if (typeof IntersectionObserver !== "undefined") {
      intersectionObserver = new IntersectionObserver(
        (entries) => {
          for (const item of entries) {
            const mediaId = elementToId.get(item.target);
            const tracked = mediaId ? trackedMedia.get(mediaId) : null;
            if (tracked) {
              tracked.inViewport = item.isIntersecting;
            }
          }
          scheduleReposition();
        },
        { threshold: [0, 0.1] }
      );
      for (const entry of trackedMedia.values()) {
        if (entry.el && entry.el.isConnected) {
          try { intersectionObserver.observe(entry.el); } catch (_) {}
        }
      }
    }

    cleanupTimer = setInterval(() => {
      if (!isActive) return;
      let changed = false;
      let headlessChanged = false;

      for (const [mediaId, entry] of trackedMedia.entries()) {
        if (!entry.el || !entry.el.isConnected) {
          if (entry.btnEl) entry.btnEl.remove();
          trackedMedia.delete(mediaId);
          if (openDropdown && openDropdown.mediaId === mediaId) closeDropdown();
          changed = true;
        }
      }
      for (const [key, hs] of headlessSources.entries()) {
        if (hs.kind === "hidden_dom" && (!hs.el || !hs.el.isConnected)) {
          headlessSources.delete(key);
          headlessChanged = true;
        }
      }
      if (headlessChanged) updateHeadlessDock();
      if (changed) scheduleReposition();
      maybeSuspendIdleUiListeners();
    }, 3000);
  }

  function suspendIdleUiListeners() {
    if (!heavyListenersAttached) return;
    heavyListenersAttached = false;
    document.removeEventListener("pointermove", onPointerMove);
    document.removeEventListener("mousedown", onDocClickOutside, true);
    document.removeEventListener("keydown", onKeyDown, true);
    document.removeEventListener("fullscreenchange", reparentOverlayHost, true);
    document.removeEventListener("webkitfullscreenchange", reparentOverlayHost, true);
    window.removeEventListener("scroll", scheduleReposition, true);
    window.removeEventListener("resize", scheduleReposition);

    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    if (intersectionObserver) {
      intersectionObserver.disconnect();
      intersectionObserver = null;
    }
    if (cleanupTimer) {
      clearInterval(cleanupTimer);
      cleanupTimer = null;
    }
    if (repositionRaf) {
      window.cancelAnimationFrame(repositionRaf);
      repositionRaf = 0;
    }
  }

  function hasActiveUiWork() {
    return (
      trackedMedia.size > 0 ||
      headlessSources.size > 0 ||
      activeJobs.size > 0 ||
      !!openDropdown ||
      hasHeadlessMedia()
    );
  }

  function maybeSuspendIdleUiListeners() {
    if (heavyListenersAttached && !hasActiveUiWork()) {
      suspendIdleUiListeners();
    }
  }

  function ensureUiMounted() {
    if (!isActive) return false;
    if (!uiMounted || !hostEl || !hostEl.isConnected) {
      mountShadowUi();
    }
    if (!heavyListenersAttached) {
      attachHeavyUiListeners();
    }
    if (!frameMediaHydrated) {
      hydrateFrameMediaOnce();
    }
    return uiMounted;
  }

  async function hydrateFrameMediaOnce() {
    if (frameMediaHydrated || !isActive) return;
    frameMediaHydrated = true;

    const frameState = await sendRuntimeMessage({ cmd: "get_frame_media" });
    if (!isActive) return;
    if (frameState && frameState.ok) {
      if (frameState.settings) {
        settings = RTS.normalizeSettings(frameState.settings);
        if (!shouldOverlayBeActive()) {
          deactivateOverlay();
          return;
        }
        applyThemeToUi();
      }
      if (Array.isArray(frameState.streams)) {
        sniffedStreams = frameState.streams;
      }
      const hasJobs =
        frameState.activeJobs &&
        (Array.isArray(frameState.activeJobs)
          ? frameState.activeJobs.length > 0
          : Object.keys(frameState.activeJobs).length > 0);
      if (hasJobs || hasHeadlessMedia()) {
        ensureUiMounted();
      }
      if (uiMounted) {
        updateHeadlessDock();
        restoreActiveJobsFromFrame(frameState.activeJobs);
        if (openDropdown) refreshDropdownDynamicLists();
      }
    }
  }

  /* ---------------------------------------------------------------- */
  /* Lifecycle: Activate / Deactivate                                  */
  /* ---------------------------------------------------------------- */
  function activateOverlay() {
    if (isActive) return;
    isActive = true;
    attachDiscoveryListeners();

    // Zero Shadow DOM / timer / observer / IPC overhead on pages with no media.
    if (document.querySelector("video, audio")) {
      scanExistingMedia();
      hydrateFrameMediaOnce();
    }
  }

  function deactivateOverlay() {
    if (!isActive) return;
    isActive = false;
    frameMediaHydrated = false;
    detachDiscoveryListeners();
    suspendIdleUiListeners();
    teardownShadowUi();
    trackedMedia.clear();
    headlessSources.clear();
    for (const meta of pendingProbes.values()) {
      if (meta && meta.safetyTimer) clearTimeout(meta.safetyTimer);
    }
    pendingProbes.clear();
  }

  function syncActivationState() {
    if (shouldOverlayBeActive()) {
      if (!isActive) {
        activateOverlay();
      } else {
        if (uiMounted) {
          applyThemeToUi();
        }
        if (hasHeadlessMedia()) {
          ensureUiMounted();
        }
        if (uiMounted) {
          updateHeadlessDock();
        }
        if (settings.visibilityMode === "hover" && document.querySelector("video, audio")) {
          scanExistingMedia();
        }
        scheduleReposition();
        maybeSuspendIdleUiListeners();
      }
    } else if (isActive) {
      deactivateOverlay();
    }
  }

  /* ---------------------------------------------------------------- */
  /* Messages from background.js & chrome.storage.onChanged            */
  /* ---------------------------------------------------------------- */
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || !msg.event) return;

    if (msg.event === "sniffed_media") {
      sniffedStreams = Array.isArray(msg.streams) ? msg.streams : [];
      if (isActive) {
        if (sniffedStreams.length > 0 && hasHeadlessMedia()) {
          ensureUiMounted();
        }
        if (uiMounted) {
          updateHeadlessDock();
          if (openDropdown) {
            refreshDropdownDynamicLists();
          }
        }
      }
      return;
    }

    if (msg.event === "media_probe_result") {
      if (isActive) {
        handleMediaProbeResult(msg);
      }
      return;
    }

    if (msg.event === "job_update") {
      if (isActive) {
        ensureUiMounted();
        handleJobUpdate(msg);
      }
      return;
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    let changed = false;
    if (changes.retrotubeSettings) {
      settings = RTS.normalizeSettings(changes.retrotubeSettings.newValue);
      changed = true;
    }
    if (changes.retrotubeTheme) {
      storedTheme = changes.retrotubeTheme.newValue || null;
      changed = true;
    }
    if (changed) {
      syncActivationState();
    }
  });

  /* ---------------------------------------------------------------- */
  /* Boot                                                              */
  /* ---------------------------------------------------------------- */
  async function boot() {
    try {
      const data = await chrome.storage.local.get(["retrotubeSettings", "retrotubeTheme"]);
      settings = RTS.normalizeSettings(data.retrotubeSettings);
      storedTheme = data.retrotubeTheme || null;
    } catch (_) {
      settings = RTS.normalizeSettings(null);
      storedTheme = null;
    }

    if (window.matchMedia) {
      colorSchemeMedia = window.matchMedia("(prefers-color-scheme: light)");
      const onSchemeChange = () => {
        if (isActive) applyThemeToUi();
      };
      if (typeof colorSchemeMedia.addEventListener === "function") {
        colorSchemeMedia.addEventListener("change", onSchemeChange);
      }
    }

    syncActivationState();
  }

  boot();
})();
