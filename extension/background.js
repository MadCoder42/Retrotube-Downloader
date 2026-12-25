/**
 * background.js
 * ---------------------------------------------------------------------
 * Service worker for RetroTube Downloader.
 *
 * This is the only part of the extension that talks to the outside
 * world besides the popup itself. Its job is narrow on purpose:
 *
 *   1. Open (and keep open) a Native Messaging port to the local
 *      Python bridge script (native-host/retrotube_host.py), which is
 *      the process that actually runs yt-dlp / ffmpeg on the user's
 *      machine.
 *   2. Forward requests from the popup (probe / download video /
 *      download audio / download subtitles) to that bridge.
 *   3. Forward progress / result / error events from the bridge back
 *      to the popup, and also cache the latest state in
 *      chrome.storage.session so that if the popup is closed and
 *      reopened mid-download, it can immediately show where things
 *      stand.
 *
 * No video/audio bytes ever pass through this file — it only ever
 * exchanges small JSON control messages with the native host. The
 * native host writes files straight to disk on the user's computer.
 * ---------------------------------------------------------------------
 */

const HOST_NAME = "com.retrotube.downloader";

// MV3 service workers get torn down by Chrome after ~30s with no
// activity it recognizes as "work in progress." A native messaging
// port sitting quietly between progress ticks doesn't reliably count,
// and tearing the worker down disconnects the port, which sends EOF to
// retrotube_host.py -- which exits, killing the in-progress download
// out from under us. A repeating alarm is the standard workaround:
// each firing is treated as activity and resets the idle clock.
const KEEP_ALIVE_ALARM = "retrotube-keepalive";

function startKeepAlive() {
  chrome.alarms.create(KEEP_ALIVE_ALARM, { periodInMinutes: 0.4 });
}

function stopKeepAlive() {
  chrome.alarms.clear(KEEP_ALIVE_ALARM);
}

const PLAYLIST_COOLDOWN_ALARM = "retrotube-playlist-cooldown";

function resetPlaylistState() {
  state.playlist.url = null;
  state.playlist.info = null;
  state.playlist.entries = [];
  state.playlist.currentIndex = -1;
  state.playlist.completedCount = 0;
  state.playlist.status = "idle";
}

function advancePlaylistQueue() {
  const pl = state.playlist;
  if (pl.status !== "running") return;

  const nextIndex = pl.currentIndex + 1;
  if (nextIndex >= pl.entries.length) {
    // All done
    finishPlaylist();
    return;
  }

  pl.currentIndex = nextIndex;
  const entry = pl.entries[pl.currentIndex];
  const jobId = uid();

  state.currentJobId = jobId;
  state.currentUrl = entry.url;
  startKeepAlive();

  const action =
    pl.downloadType === "audio" ? "download_audio" :
    pl.downloadType === "subtitles" ? "download_subtitle" :
    "download_video";
  const payload = {
    action,
    id: jobId,
    url: entry.url,
    ...pl.downloadOpts,
  };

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
  stopKeepAlive();
  resetPlaylistState();
  persistState();
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === PLAYLIST_COOLDOWN_ALARM) {
    advancePlaylistQueue();
    return;
  }
  if (alarm.name !== KEEP_ALIVE_ALARM) return;
  if (!state.currentJobId && state.playlist.status !== "running") {
    stopKeepAlive();
    return;
  }
  // Touching the port (even a message the host just ignores) is a
  // stronger activity signal than only handling the alarm event, and
  // it doubles as a liveness probe: if the underlying process died,
  // this will surface as an onDisconnect very quickly instead of us
  // silently waiting for the user to notice.
  sendToNative({ action: "ping", id: uid() });
});

function uid() {
  return (crypto.randomUUID && crypto.randomUUID()) || String(Date.now() + Math.random());
}

/** @type {chrome.runtime.Port|null} */
let nativePort = null;

/** In-memory mirror of chrome.storage.session, kept for quick sync reads. */
let state = {
  connected: false,
  lastError: null,
  currentUrl: null,
  info: null,      // last "info" payload from probe
  progress: null,  // last "progress" payload
  result: null,    // last "finished" payload
  currentJobId: null, // id of the in-flight download_* job, if any (backs Stop/cancel)
  log: [],         // rolling console-style log for the popup's terminal view

  // Playlist queue state
  playlist: {
    url: null,              // playlist URL being processed
    info: null,             // {title, uploader, video_count}
    entries: [],            // [{title, url, duration, duration_string, id}]
    currentIndex: -1,       // 0-based index of downloading entry (-1 = none started)
    completedCount: 0,      // how many have finished successfully
    cooldownSeconds: 5,     // delay between downloads
    downloadType: "video",  // "video" or "audio"
    downloadOpts: {},       // extra opts for download_video / download_audio
    status: "idle",         // "idle" | "running" | "stopped"
  },
};

function pushLog(line) {
  const stamped = `[${new Date().toLocaleTimeString()}] ${line}`;
  state.log.push(stamped);
  if (state.log.length > 200) state.log.shift();
  persistState();
}

const PROGRESS_PERSIST_MS = 1000;
let lastProgressPersistAt = 0;
let progressPersistTimer = null;

function persistState() {
  if (progressPersistTimer) {
    clearTimeout(progressPersistTimer);
    progressPersistTimer = null;
  }
  lastProgressPersistAt = Date.now();
  chrome.storage.session.set({ retrotubeState: state }).catch(() => {});
}

// Throttle chrome.storage.session writes during high-frequency download
// progress ticks so serializing the full state (log + playlist entries)
// doesn't saturate the service worker event loop or back up the native
// messaging stdout pipe.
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
      // Merge, but guard the nested playlist object so a partial save
      // (e.g. from an older version without playlist fields) doesn't
      // clobber the default playlist shape.
      const restored = saved.retrotubeState;
      if (!restored.playlist) {
        restored.playlist = { ...state.playlist };
      }
      state = { ...state, ...restored };
      if (state.currentJobId || state.playlist.status === "running") startKeepAlive();
    }
  } catch (e) {
    /* storage.session may not be ready yet on very first install */
  }
}
restoreState();

function broadcast(event, data) {
  chrome.runtime.sendMessage({ event, data }).catch(() => {
    // No popup is open right now — that's fine, state is already
    // persisted above and will be picked up on next popup open.
  });
}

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
    state.connected = false;
    state.lastError = err;
    pushLog(`Bridge disconnected: ${err}`);
    broadcast("connection", { connected: false, error: err });
    nativePort = null;
  });

  return nativePort;
}

function handleNativeMessage(msg) {
  const type = msg.type;

  if (type === "info") {
    state.info = msg;
    pushLog(`Got video info: "${msg.title || "unknown title"}"`);
    broadcast("info", msg);
  } else if (type === "progress") {
    state.progress = msg;
    broadcast("progress", msg);
    if (msg.status === "downloading") {
      persistProgressState();
      return;
    }
  } else if (type === "finished") {
    state.progress = null;
    state.result = msg;
    pushLog(`Finished: ${msg.filepath || msg.message || "done"}`);
    broadcast("finished", msg);

    if (state.playlist.status === "running" && state.currentJobId === msg.id) {
      // Playlist mode: count completion, then cooldown before next item
      state.playlist.completedCount++;
      state.currentJobId = null;
      persistState();
      broadcast("playlist_progress", {
        currentIndex: state.playlist.currentIndex,
        completedCount: state.playlist.completedCount,
        totalCount: state.playlist.entries.length,
        status: "cooldown",
      });
      // Schedule next item after cooldown
      const delayMin = Math.max(0, state.playlist.cooldownSeconds) / 60;
      chrome.alarms.create(PLAYLIST_COOLDOWN_ALARM, { delayInMinutes: delayMin });
      // Keep keep-alive running during cooldown
    } else {
      if (state.currentJobId === msg.id) { state.currentJobId = null; stopKeepAlive(); }
    }
  } else if (type === "cancelled") {
    state.progress = null;
    pushLog(`Cancelled: ${msg.message || "download stopped and removed"}`);
    broadcast("cancelled", msg);

    if (state.playlist.status === "running" && state.currentJobId === msg.id) {
      // User stopped the queue — halt entirely
      state.playlist.status = "stopped";
      state.currentJobId = null;
      stopKeepAlive();
      broadcast("playlist_finished", {
        completedCount: state.playlist.completedCount,
        totalCount: state.playlist.entries.length,
        status: "stopped",
      });
      resetPlaylistState();
    } else {
      if (state.currentJobId === msg.id) { state.currentJobId = null; stopKeepAlive(); }
    }
  } else if (type === "error") {
    state.progress = null;
    pushLog(`ERROR: ${msg.message}`);
    broadcast("error", msg);

    if (state.playlist.status === "running" && state.currentJobId === msg.id) {
      // Error on current playlist item — skip it and continue the queue
      pushLog(`Skipping playlist item due to error, continuing...`);
      state.currentJobId = null;
      persistState();
      const delayMin = Math.max(0, state.playlist.cooldownSeconds) / 60;
      chrome.alarms.create(PLAYLIST_COOLDOWN_ALARM, { delayInMinutes: delayMin });
    } else {
      if (state.currentJobId === msg.id) { state.currentJobId = null; stopKeepAlive(); }
    }
  } else if (type === "playlist_info") {
    // Playlist probe result — cache in state and forward to popup
    state.playlist.info = {
      title: msg.title,
      uploader: msg.uploader,
      video_count: msg.entry_count || msg.video_count,
    };
    state.playlist.entries = msg.entries || [];
    state.playlist.url = state.currentUrl;
    pushLog(`Got playlist info: "${msg.title || "untitled"}" — ${state.playlist.entries.length} videos`);
    broadcast("playlist_info", msg);
  } else if (type === "log") {
    pushLog(msg.message);
  } else {
    pushLog(`Unrecognized message from bridge: ${JSON.stringify(msg)}`);
  }
  persistState();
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

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.cmd) return;

  switch (msg.cmd) {
    case "get_state": {
      sendResponse(state);
      return true;
    }

    case "probe": {
      state.currentUrl = msg.url;
      state.info = null;
      state.result = null;
      pushLog(`Probing: ${msg.url}`);
      const ok = sendToNative({ action: "probe", id: msg.id, url: msg.url });
      sendResponse({ ok });
      return true;
    }

    case "download_video": {
      state.currentJobId = msg.id;
      startKeepAlive();
      pushLog(`Requesting video download @ ${msg.heightLabel}: ${msg.url}`);
      const ok = sendToNative({
        action: "download_video",
        id: msg.id,
        url: msg.url,
        height: msg.height,
        height_label: msg.heightLabel,
      });
      sendResponse({ ok });
      return true;
    }

    case "download_audio": {
      state.currentJobId = msg.id;
      startKeepAlive();
      pushLog(`Requesting audio download (${msg.format}, ${msg.quality}): ${msg.url}`);
      const ok = sendToNative({
        action: "download_audio",
        id: msg.id,
        url: msg.url,
        format: msg.format,
        quality: msg.quality,
      });
      sendResponse({ ok });
      return true;
    }

    case "download_subtitle": {
      state.currentJobId = msg.id;
      startKeepAlive();
      pushLog(`Requesting subtitles (${msg.lang}, ${msg.subFormat}${msg.auto ? ", auto-generated" : ""}): ${msg.url}`);
      const ok = sendToNative({
        action: "download_subtitle",
        id: msg.id,
        url: msg.url,
        lang: msg.lang,
        sub_format: msg.subFormat,
        auto: !!msg.auto,
      });
      sendResponse({ ok });
      return true;
    }

    case "probe_playlist": {
      state.currentUrl = msg.url;
      state.info = null;
      state.playlist.info = null;
      state.playlist.entries = [];
      pushLog(`Probing playlist: ${msg.url}`);
      const ok = sendToNative({ action: "probe_playlist", id: msg.id, url: msg.url });
      sendResponse({ ok });
      return true;
    }

    case "start_playlist": {
      state.playlist.status = "running";
      state.playlist.currentIndex = -1;
      state.playlist.completedCount = 0;
      state.playlist.downloadType = msg.downloadType || "video";
      state.playlist.downloadOpts = msg.downloadOpts || {};
      state.playlist.cooldownSeconds = msg.cooldownSeconds != null ? msg.cooldownSeconds : 5;
      pushLog(`Starting playlist download (${state.playlist.entries.length} videos, cooldown ${state.playlist.cooldownSeconds}s)`);
      advancePlaylistQueue();
      sendResponse({ ok: true });
      return true;
    }

    case "stop_playlist": {
      // Cancel current job (if any) and halt the queue entirely
      if (state.currentJobId) {
        sendToNative({ action: "cancel_job", id: uid(), job_id: state.currentJobId });
      }
      state.playlist.status = "stopped";
      pushLog("Playlist download stopped by user.");
      broadcast("playlist_finished", {
        completedCount: state.playlist.completedCount,
        totalCount: state.playlist.entries.length,
        status: "stopped",
      });
      resetPlaylistState();
      stopKeepAlive();
      sendResponse({ ok: true });
      return true;
    }

    case "cancel_job": {
      pushLog(`Stopping job ${msg.jobId}...`);
      const ok = sendToNative({ action: "cancel_job", id: uid(), job_id: msg.jobId });
      sendResponse({ ok });
      return true;
    }

    case "reconnect": {
      if (nativePort) {
        try { nativePort.disconnect(); } catch (e) {}
        nativePort = null;
      }
      const port = ensureNativePort();
      sendResponse({ ok: !!port });
      return true;
    }

    default:
      return false;
  }
});

// Try to warm up the connection as soon as the browser starts / the
// extension is installed or updated, so the very first popup open
// doesn't have to wait on process spawn.
chrome.runtime.onInstalled.addListener(() => ensureNativePort());
chrome.runtime.onStartup.addListener(() => ensureNativePort());
