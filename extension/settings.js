/**
 * settings.js
 * ---------------------------------------------------------------------
 * Shared settings schema, normalization, domain blocklist matching,
 * media URL classification, and known yt-dlp extractor host detection.
 *
 * Loaded as a classic script in:
 *   - background.js (via importScripts("settings.js"))
 *   - content.js    (via manifest content_scripts)
 *   - options.html / popup.html (via <script src="settings.js">)
 *   - Node.js unit tests (via globalThis.RetroTubeSettings)
 * ---------------------------------------------------------------------
 */

(function initRetroTubeSettings(root) {
  "use strict";

  const DEFAULT_SETTINGS = Object.freeze({
    overlayEnabled: true,
    headlessAudioDock: true,
    iconPosition: "top-right",
    visibilityMode: "playing",
    excludedDomains: Object.freeze([]),
    sendCookies: false,
    cookieAllowedDomains: Object.freeze([]),
    allowLanUrls: false,
    defaultVideoFormat: "mp4",
    defaultVideoQuality: "best",
    defaultAudioFormat: "mp3",
    defaultAudioQuality: "best",
    defaultSubFormat: "srt",
    downloadDir: "",
    concurrentFragments: 8,
    theme: "system",
  });

  const VALID_ICON_POSITIONS = new Set(["top-right", "top-left"]);
  const VALID_VISIBILITY_MODES = new Set(["playing", "hover"]);
  const VALID_VIDEO_FORMATS = new Set(["mp4", "mkv", "webm"]);
  const VALID_VIDEO_QUALITIES = new Set(["best", "2160", "1440", "1080", "720", "480", "360"]);
  const VALID_AUDIO_FORMATS = new Set(["mp3", "m4a", "opus", "wav"]);
  const VALID_AUDIO_QUALITIES = new Set(["best", "320", "256", "192", "128", "96", "64"]);
  const VALID_SUB_FORMATS = new Set(["srt", "vtt", "ass"]);
  const VALID_THEMES = new Set(["system", "dark", "light"]);

  const DISALLOWED_SCHEMES = new Set([
    "data:",
    "blob:",
    "chrome:",
    "chrome-extension:",
    "moz-extension:",
    "edge:",
    "about:",
    "javascript:",
    "file:",
    "ws:",
    "wss:",
  ]);

  // Raw transport/fragment extensions that must never be treated as standalone media.
  const SEGMENT_EXTENSIONS = new Set([
    "ts",
    "m4s",
    "cmfv",
    "cmfa",
    "f4s",
    "m4f",
  ]);

  const SEGMENT_MIME_TYPES = new Set([
    "video/mp2t",
    "video/iso.segment",
    "audio/iso.segment",
  ]);

  const NON_MEDIA_MIME_PREFIXES = [
    "text/html",
    "text/css",
    "text/javascript",
    "application/javascript",
    "application/x-javascript",
    "application/ecmascript",
    "application/json",
    "image/",
    "font/",
  ];

  const HLS_MIME_TYPES = new Set([
    "application/vnd.apple.mpegurl",
    "application/x-mpegurl",
    "audio/mpegurl",
    "audio/x-mpegurl",
    "application/mpegurl",
  ]);

  const DASH_MIME_TYPES = new Set([
    "application/dash+xml",
  ]);

  const SUBTITLE_EXTENSIONS = new Set([
    "vtt",
    "srt",
    "ass",
    "ssa",
    "ttml",
    "dfxp",
    "sbv",
  ]);

  const SUBTITLE_MIME_TYPES = new Set([
    "text/vtt",
    "application/x-subrip",
    "text/srt",
    "text/x-ssa",
    "text/x-ass",
    "application/ttml+xml",
  ]);

  const AUDIO_EXTENSIONS = new Set([
    "mp3",
    "m4a",
    "aac",
    "opus",
    "oga",
    "ogg",
    "wav",
    "flac",
    "weba",
    "wma",
    "aiff",
    "aif",
  ]);

  const VIDEO_EXTENSIONS = new Set([
    "mp4",
    "m4v",
    "webm",
    "mkv",
    "mov",
    "ogv",
    "flv",
    "avi",
    "3gp",
    "3g2",
    "wmv",
  ]);

  const YOUTUBE_HOSTS = new Set([
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
  ]);

  const PLAYLIST_ANY_SEGMENTS = new Set([
    "playlist",
    "playlists",
    "sets",
    "album",
    "albums",
    "collections",
  ]);

  const PLAYLIST_TERMINAL_SEGMENTS = new Set([
    "tracks",
    "videos",
    "streams",
    "releases",
  ]);

  const MAX_REDACTED_FALLBACK_LEN = 120;

  const KNOWN_EXTRACTOR_HOSTS = [
    "youtube.com",
    "youtu.be",
    "youtube-nocookie.com",
    "vimeo.com",
    "twitch.tv",
    "soundcloud.com",
    "dailymotion.com",
    "dai.ly",
    "tiktok.com",
    "bilibili.com",
    "b23.tv",
    "bandcamp.com",
    "reddit.com",
    "redd.it",
    "x.com",
    "twitter.com",
    "instagram.com",
    "facebook.com",
    "fb.watch",
    "rumble.com",
    "aparat.com",
    "odysee.com",
    "kick.com",
    "nicovideo.jp",
    "mixcloud.com",
    "streamable.com",
    "vk.com",
    "ok.ru",
    "loom.com",
    "wistia.com",
    "ted.com",
    "arte.tv",
    "bbc.co.uk",
    "crunchyroll.com",
    "nebula.tv",
    "dropout.tv",
    "patreon.com",
    "pinterest.com",
    "linkedin.com",
    "tumblr.com",
    "bsky.app",
    "threads.net",
  ];

  /**
   * Extracts a clean lowercase hostname from a URL or bare domain string.
   * Preserves exact subdomain labels (including "www.") so callers can match
   * exact or parent domains unambiguously via isDomainExcluded().
   *
   * @param {string} input
   * @returns {string}
   */
  function normalizeDomain(input) {
    if (typeof input !== "string") return "";
    let raw = input.trim().toLowerCase();
    if (!raw) return "";

    // Reject internal / non-network schemes explicitly.
    const schemeMatch = raw.match(/^([a-z][a-z0-9+.-]*:)/i);
    if (schemeMatch && DISALLOWED_SCHEMES.has(schemeMatch[1].toLowerCase())) {
      return "";
    }

    // Strip wildcard prefix such as "*.example.com" or leading dots ".example.com"
    if (raw.startsWith("*.")) {
      raw = raw.slice(2);
    }
    raw = raw.replace(/^\.+/, "");
    if (!raw) return "";

    // Handle protocol-relative URLs
    if (raw.startsWith("//")) {
      raw = "http:" + raw;
    }

    // Reject inputs containing whitespace
    if (/\s/.test(raw)) return "";

    let hostname = "";
    try {
      const candidate = raw.includes("://") ? raw : `http://${raw}`;
      const parsed = new URL(candidate);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return "";
      }
      hostname = (parsed.hostname || "").toLowerCase();
    } catch (_err) {
      return "";
    }

    // Strip any leading/trailing dots (e.g. FQDN trailing dot "example.com.")
    hostname = hostname.replace(/^\.+|\.+$/g, "");
    if (!hostname) return "";

    // Reject malformed hostnames (e.g. empty labels like "a..b")
    if (hostname.includes("..")) return "";

    // Allow IPv6 literals or standard hostname characters
    if (hostname.startsWith("[") && hostname.endsWith("]")) {
      return hostname;
    }
    if (!/^[a-z0-9.-]+$/.test(hostname)) {
      return "";
    }

    return hostname;
  }

  /**
   * Returns true if hostname matches any entry in excludedDomains either
   * exactly ("example.com" === "example.com") or as a subdomain
   * ("sub.example.com" / "www.example.com" ends with ".example.com").
   *
   * @param {string} hostname
   * @param {string[]} excludedDomains
   * @returns {boolean}
   */
  function isDomainExcluded(hostname, excludedDomains) {
    const host = normalizeDomain(hostname);
    if (!host || !Array.isArray(excludedDomains) || excludedDomains.length === 0) {
      return false;
    }
    for (let i = 0; i < excludedDomains.length; i++) {
      const domain = normalizeDomain(excludedDomains[i]);
      if (!domain) continue;
      if (host === domain || host.endsWith("." + domain)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Merges raw settings with DEFAULT_SETTINGS, validating enums, clamping
   * concurrentFragments to [1..32], and normalizing/deduplicating excludedDomains.
   *
   * @param {object} [raw]
   * @returns {object}
   */
  function normalizeSettings(raw) {
    const src = raw && typeof raw === "object" ? raw : {};

    const overlayEnabled =
      typeof src.overlayEnabled === "boolean"
        ? src.overlayEnabled
        : DEFAULT_SETTINGS.overlayEnabled;

    const headlessAudioDock =
      typeof src.headlessAudioDock === "boolean"
        ? src.headlessAudioDock
        : DEFAULT_SETTINGS.headlessAudioDock;

    const iconPosition = VALID_ICON_POSITIONS.has(src.iconPosition)
      ? src.iconPosition
      : DEFAULT_SETTINGS.iconPosition;

    const visibilityMode = VALID_VISIBILITY_MODES.has(src.visibilityMode)
      ? src.visibilityMode
      : DEFAULT_SETTINGS.visibilityMode;

    const excludedDomains = [];
    const seenDomains = new Set();
    if (Array.isArray(src.excludedDomains)) {
      for (let i = 0; i < src.excludedDomains.length; i++) {
        const d = normalizeDomain(src.excludedDomains[i]);
        if (d && !seenDomains.has(d)) {
          seenDomains.add(d);
          excludedDomains.push(d);
        }
      }
    }

    const sendCookies =
      typeof src.sendCookies === "boolean"
        ? src.sendCookies
        : DEFAULT_SETTINGS.sendCookies;

    const cookieAllowedDomains = [];
    const seenCookieDomains = new Set();
    if (Array.isArray(src.cookieAllowedDomains)) {
      for (let i = 0; i < src.cookieAllowedDomains.length; i++) {
        const d = normalizeDomain(src.cookieAllowedDomains[i]);
        if (d && !seenCookieDomains.has(d)) {
          seenCookieDomains.add(d);
          cookieAllowedDomains.push(d);
        }
      }
    }

    const allowLanUrls =
      typeof src.allowLanUrls === "boolean"
        ? src.allowLanUrls
        : DEFAULT_SETTINGS.allowLanUrls;

    const rawVideoFmt =
      typeof src.defaultVideoFormat === "string"
        ? src.defaultVideoFormat.trim().toLowerCase()
        : "";
    const defaultVideoFormat = VALID_VIDEO_FORMATS.has(rawVideoFmt)
      ? rawVideoFmt
      : DEFAULT_SETTINGS.defaultVideoFormat;

    const rawVideoQual =
      src.defaultVideoQuality != null
        ? String(src.defaultVideoQuality).trim().toLowerCase()
        : "";
    const defaultVideoQuality = VALID_VIDEO_QUALITIES.has(rawVideoQual)
      ? rawVideoQual
      : DEFAULT_SETTINGS.defaultVideoQuality;

    const rawAudioFmt =
      typeof src.defaultAudioFormat === "string"
        ? src.defaultAudioFormat.trim().toLowerCase()
        : "";
    const defaultAudioFormat = VALID_AUDIO_FORMATS.has(rawAudioFmt)
      ? rawAudioFmt
      : DEFAULT_SETTINGS.defaultAudioFormat;

    const rawAudioQual =
      src.defaultAudioQuality != null
        ? String(src.defaultAudioQuality).trim().toLowerCase()
        : "";
    const defaultAudioQuality = VALID_AUDIO_QUALITIES.has(rawAudioQual)
      ? rawAudioQual
      : DEFAULT_SETTINGS.defaultAudioQuality;

    const rawSubFmt =
      typeof src.defaultSubFormat === "string"
        ? src.defaultSubFormat.trim().toLowerCase()
        : "";
    const defaultSubFormat = VALID_SUB_FORMATS.has(rawSubFmt)
      ? rawSubFmt
      : DEFAULT_SETTINGS.defaultSubFormat;

    const downloadDir =
      typeof src.downloadDir === "string" ? src.downloadDir.trim() : DEFAULT_SETTINGS.downloadDir;

    let concurrentFragments = DEFAULT_SETTINGS.concurrentFragments;
    if (src.concurrentFragments !== undefined && src.concurrentFragments !== null && src.concurrentFragments !== "") {
      const parsed = Number(src.concurrentFragments);
      if (Number.isFinite(parsed)) {
        concurrentFragments = Math.max(1, Math.min(32, Math.round(parsed)));
      }
    }

    const rawTheme =
      typeof src.theme === "string" ? src.theme.trim().toLowerCase() : "";
    const theme = VALID_THEMES.has(rawTheme) ? rawTheme : DEFAULT_SETTINGS.theme;

    return {
      overlayEnabled,
      headlessAudioDock,
      iconPosition,
      visibilityMode,
      excludedDomains,
      sendCookies,
      cookieAllowedDomains,
      allowLanUrls,
      defaultVideoFormat,
      defaultVideoQuality,
      defaultAudioFormat,
      defaultAudioQuality,
      defaultSubFormat,
      downloadDir,
      concurrentFragments,
      theme,
    };
  }

  /**
   * Classifies a candidate media URL and optional Content-Type header into:
   *   "hls" | "dash" | "video" | "audio" | "subtitle" | null
   *
   * Explicitly ignores:
   *   - Non-http(s) URLs (data:, blob:, chrome-extension:, etc.)
   *   - Raw media transport segments (.ts, .m4s, .cmfv, .cmfa, .f4s, .m4f)
   *   - MPEG-TS / ISO segment MIME types (video/mp2t, video/iso.segment, audio/iso.segment)
   *   - YouTube raw MSE googlevideo.com/videoplayback streams
   *
   * @param {string} url
   * @param {string} [contentType]
   * @returns {"hls"|"dash"|"video"|"audio"|"subtitle"|null}
   */
  function classifyMediaUrl(url, contentType) {
    if (typeof url !== "string") return null;
    const trimmed = url.trim();
    if (!trimmed) return null;

    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch (_err) {
      return null;
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }

    const host = (parsed.hostname || "").toLowerCase();
    const pathname = (parsed.pathname || "").toLowerCase();

    // Ignore YouTube raw MSE chunk URLs
    if (
      (host === "googlevideo.com" || host.endsWith(".googlevideo.com")) &&
      pathname.includes("/videoplayback")
    ) {
      return null;
    }

    // Ignore SoundCloud HLS byte-range audio segments (e.g. /media/0/159999/xxxx.128.mp3 or .opus)
    // while keeping full HLS playlists (/playlist/...m3u8) and progressive tracks intact.
    if (
      (host === "sndcdn.com" || host.endsWith(".sndcdn.com")) &&
      /\/media\/\d+\/\d+\//i.test(pathname)
    ) {
      return null;
    }

    const extMatch = pathname.match(/\.([a-z0-9]{2,6})$/);
    const ext = extMatch ? extMatch[1] : "";

    // Always ignore raw transport/fragment segments regardless of Content-Type
    if (ext && SEGMENT_EXTENSIONS.has(ext)) {
      return null;
    }

    const ct =
      typeof contentType === "string"
        ? contentType.split(";")[0].trim().toLowerCase()
        : "";

    if (ct && SEGMENT_MIME_TYPES.has(ct)) {
      return null;
    }

    // Reject clear non-media responses (e.g. HTML error page at a .mp4 URL)
    if (ct) {
      for (let i = 0; i < NON_MEDIA_MIME_PREFIXES.length; i++) {
        const prefix = NON_MEDIA_MIME_PREFIXES[i];
        if (prefix.endsWith("/") ? ct.startsWith(prefix) : ct === prefix) {
          return null;
        }
      }
    }

    // 1. HLS manifests
    if (ext === "m3u8" || HLS_MIME_TYPES.has(ct)) {
      return "hls";
    }

    // 2. DASH manifests
    if (ext === "mpd" || DASH_MIME_TYPES.has(ct)) {
      return "dash";
    }

    // 3. Subtitles
    if (SUBTITLE_EXTENSIONS.has(ext) || SUBTITLE_MIME_TYPES.has(ct)) {
      return "subtitle";
    }

    // 4. Explicit MIME-based audio / video classification
    if (ct.startsWith("audio/")) {
      return "audio";
    }
    if (ct.startsWith("video/")) {
      return "video";
    }

    // 5. Extension-based fallback (for missing or generic octet-stream Content-Type)
    if (AUDIO_EXTENSIONS.has(ext)) {
      return "audio";
    }
    if (VIDEO_EXTENSIONS.has(ext)) {
      return "video";
    }

    return null;
  }

  /**
   * Returns true if the given hostname (or URL) belongs to a well-known
   * yt-dlp extractor platform (including subdomains).
   *
   * @param {string} hostname
   * @returns {boolean}
   */
  function isKnownExtractorHost(hostname) {
    const host = normalizeDomain(hostname);
    if (!host) return false;
    for (let i = 0; i < KNOWN_EXTRACTOR_HOSTS.length; i++) {
      const target = KNOWN_EXTRACTOR_HOSTS[i];
      if (host === target || host.endsWith("." + target)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Returns true if the URL is clearly a feed, homepage, discovery, search,
   * library, or user-profile page rather than a single playable video/track.
   * Used so on-page overlays never wastefully probe a feed URL (e.g.
   * soundcloud.com/feed or youtube.com/) as a single media item.
   *
   * @param {string} rawUrl
   * @returns {boolean}
   */
  function isFeedOrCollectionUrl(rawUrl) {
    if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch (_err) {
      return false;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;

    const host = (parsed.hostname || "").toLowerCase();
    const pathname = (parsed.pathname || "/").replace(/\/+$/, "") || "/";
    const lowerPath = pathname.toLowerCase();

    if (!isKnownExtractorHost(host)) return false;

    // Root homepage on any known platform is a feed, not a single media item
    if (lowerPath === "/") return true;

    // SoundCloud-specific non-track routes
    if (host === "soundcloud.com" || host.endsWith(".soundcloud.com")) {
      const segs = lowerPath.split("/").filter(Boolean);
      if (segs.length === 0) return true;
      const top = segs[0];
      if (
        top === "feed" ||
        top === "discover" ||
        top === "stream" ||
        top === "you" ||
        top === "search" ||
        top === "stations" ||
        top === "charts" ||
        top === "people" ||
        top === "tags" ||
        top === "messages" ||
        top === "notifications" ||
        top === "settings" ||
        top === "upload" ||
        top === "pro" ||
        top === "go"
      ) {
        return true;
      }
      // On SoundCloud, a single segment "/<artist>" is a profile page and
      // "/<artist>/sets/..." or "/<artist>/likes|tracks|albums|reposts|popular-tracks"
      // are collection pages, not single tracks.
      if (segs.length === 1) return true;
      if (
        segs[1] === "sets" ||
        segs[1] === "tracks" ||
        segs[1] === "albums" ||
        segs[1] === "likes" ||
        segs[1] === "reposts" ||
        segs[1] === "popular-tracks" ||
        segs[1] === "followers" ||
        segs[1] === "following"
      ) {
        return true;
      }
      return false;
    }

    // Generic feed / collection routes on other known extractor platforms
    if (
      /^\/(feed|discover|stream|home|explore|search|results|you|likes|library|history|subscriptions|playlists|channels|following|notifications|messages|settings|trending|popular|charts|foryou|reels|shorts)(\/|$)/i.test(
        lowerPath
      )
    ) {
      // Allow /shorts/<id> and /reels/<id> which ARE single items
      if (/^\/(shorts|reels)\/[^/]+/i.test(lowerPath)) return false;
      return true;
    }

    return false;
  }

  /**
   * Returns true iff rawUrl is a string parsing to an http: or https: URL
   * with a non-empty hostname.
   *
   * @param {string} rawUrl
   * @returns {boolean}
   */
  function isValidHttpUrl(rawUrl) {
    if (typeof rawUrl !== "string") return false;
    const trimmed = rawUrl.trim();
    if (!trimmed) return false;
    try {
      const parsed = new URL(trimmed);
      return (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        typeof parsed.hostname === "string" &&
        parsed.hostname.length > 0
      );
    } catch (_err) {
      return false;
    }
  }

  /**
   * Canonicalizes a URL for page/probe caching: trims whitespace, clears
   * URL hash, and strips YouTube timestamp query parameter ("t").
   * Falls back to the trimmed rawUrl string or "" on invalid input.
   *
   * @param {string} rawUrl
   * @returns {string}
   */
  function normalizeCacheUrl(rawUrl) {
    if (typeof rawUrl !== "string") return "";
    const trimmed = rawUrl.trim();
    if (!trimmed) return "";
    try {
      const parsed = new URL(trimmed);
      parsed.hash = "";
      if (YOUTUBE_HOSTS.has((parsed.hostname || "").toLowerCase())) {
        parsed.searchParams.delete("t");
      }
      return parsed.toString();
    } catch (_err) {
      return trimmed;
    }
  }

  /**
   * Returns true for valid http(s) URLs that indicate a playlist, channel,
   * set, album, or collection (e.g., query param "list", or path segments
   * like /playlist, /playlists, /sets/, /channel/, /@, /user/, /c/, /album/,
   * /albums/, /tracks, /videos, /streams, /releases, or YouTube /watch with
   * list=). Returns false for plain single videos/tracks without list= or
   * arbitrary non-playlist pages.
   *
   * @param {string} rawUrl
   * @returns {boolean}
   */
  function isLikelyPlaylistUrl(rawUrl) {
    if (!isValidHttpUrl(rawUrl)) return false;

    let parsed;
    try {
      parsed = new URL(rawUrl.trim());
    } catch (_err) {
      return false;
    }

    // Explicit non-empty "list" query parameter (e.g. YouTube /watch?v=...&list=..., /playlist?list=...)
    const listParam = parsed.searchParams.get("list");
    if (typeof listParam === "string" && listParam.trim().length > 0) {
      return true;
    }

    const pathname = (parsed.pathname || "/").toLowerCase();
    const segs = pathname.split("/").filter(Boolean);
    if (segs.length === 0) return false;

    // Collection segments anywhere in path: /playlist, /playlists, /sets/, /album/, /albums/, /collections
    for (let i = 0; i < segs.length; i++) {
      if (PLAYLIST_ANY_SEGMENTS.has(segs[i])) {
        return true;
      }
    }

    // Handle-based channel/profile routes (/@handle, /@handle/videos, etc.),
    // excluding single-item routes such as TikTok /@creator/video/<id> or /@creator/photo/<id>.
    if (segs[0].startsWith("@") && segs[0].length > 1) {
      if (
        segs.length >= 3 &&
        (segs[1] === "video" || segs[1] === "photo" || segs[1] === "status")
      ) {
        return false;
      }
      return true;
    }

    // Channel / user / showcase routes with a target segment
    for (let i = 0; i < segs.length - 1; i++) {
      if (segs[i] === "channel" || segs[i] === "user" || segs[i] === "showcase") {
        return true;
      }
    }

    // Root-level /c/<channel> (e.g. YouTube custom channel URLs)
    if (segs[0] === "c" && segs.length >= 2) {
      return true;
    }

    // Terminal collection tabs: /tracks, /videos, /streams, /releases
    const lastSeg = segs[segs.length - 1];
    if (PLAYLIST_TERMINAL_SEGMENTS.has(lastSeg)) {
      return true;
    }

    return false;
  }

  /**
   * Redacts sensitive parts of a URL before logging:
   *   - For valid http(s) URLs: returns origin + pathname + (search ? "?<redacted>" : "")
   *     (strips user:pass credentials, query parameter values, and hash).
   *   - Otherwise: safely truncates and returns without throwing.
   *
   * @param {string} rawUrl
   * @returns {string}
   */
  function redactUrlForLog(rawUrl) {
    if (typeof rawUrl !== "string") return "";
    const trimmed = rawUrl.trim();
    if (!trimmed) return "";

    try {
      const parsed = new URL(trimmed);
      if (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        typeof parsed.hostname === "string" &&
        parsed.hostname.length > 0
      ) {
        return parsed.origin + parsed.pathname + (parsed.search ? "?<redacted>" : "");
      }
    } catch (_err) {
      // Fall through to safe fallback truncation below
    }

    const clean = trimmed.replace(/[\r\n]+/g, " ");
    return clean.length > MAX_REDACTED_FALLBACK_LEN
      ? clean.slice(0, MAX_REDACTED_FALLBACK_LEN) + "..."
      : clean;
  }

  /**
   * Sanitizes a playlist selection array into a sorted, deduplicated list of
   * valid 0-based entry indices in [0, entryCount - 1].
   * When selectedIndices is null or undefined, returns all indices [0..entryCount-1].
   * When selectedIndices is an array (including empty []), filters/deduplicates/sorts it.
   *
   * @param {number[]|null|undefined} selectedIndices
   * @param {number} entryCount
   * @returns {number[]}
   */
  function normalizePlaylistSelection(selectedIndices, entryCount) {
    const total = Number.isInteger(entryCount) && entryCount > 0 ? entryCount : 0;
    if (total === 0) return [];
    if (selectedIndices === null || selectedIndices === undefined) {
      const all = new Array(total);
      for (let i = 0; i < total; i++) all[i] = i;
      return all;
    }
    if (!Array.isArray(selectedIndices)) return [];
    const seen = new Set();
    for (let i = 0; i < selectedIndices.length; i++) {
      const raw = selectedIndices[i];
      if (typeof raw !== "number" || !Number.isInteger(raw)) continue;
      if (raw >= 0 && raw < total) {
        seen.add(raw);
      }
    }
    return Array.from(seen).sort((a, b) => a - b);
  }

  const api = {
    DEFAULT_SETTINGS,
    normalizeSettings,
    normalizeDomain,
    isDomainExcluded,
    classifyMediaUrl,
    isKnownExtractorHost,
    isFeedOrCollectionUrl,
    isValidHttpUrl,
    normalizeCacheUrl,
    isLikelyPlaylistUrl,
    redactUrlForLog,
    normalizePlaylistSelection,
  };

  root.RetroTubeSettings = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
