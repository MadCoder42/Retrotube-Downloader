/**
 * popup.js
 * ---------------------------------------------------------------------
 * Drives the redesigned Neo-Retro Arcade popup UI. Talks only to
 * background.js (never directly to the native host) via
 * chrome.runtime.sendMessage / onMessage, so downloads keep running
 * even if the popup is closed mid-transfer.
 * ---------------------------------------------------------------------
 */

const {
  DEFAULT_SETTINGS,
  normalizeSettings,
  normalizeCacheUrl,
  isValidHttpUrl,
  isLikelyPlaylistUrl,
  normalizePlaylistSelection,
} = globalThis.RetroTubeSettings;

const $ = (sel) => document.querySelector(sel);

const els = {
  arcadeShell: $("#arcadeShell"),
  refreshBtn: $("#refreshBtn"),
  settingsBtn: $("#settingsBtn"),
  connPill: $("#connPill"),
  connLed: $("#connLed"),
  connText: $("#connText"),
  offlineBanner: $("#offlineBanner"),
  helpBtn: $("#helpBtn"),
  themeToggle: $("#themeToggle"),

  thumb: $("#thumb"),
  thumbPlaceholder: $("#thumbPlaceholder"),
  videoDuration: $("#videoDuration"),
  videoTitle: $("#videoTitle"),
  videoMeta: $("#videoMeta"),

  tabs: Array.from(document.querySelectorAll(".tab-btn")),
  panels: Array.from(document.querySelectorAll(".panel")),
  playlistDot: $("#playlistDot"),

  // Video controls
  videoQualityChips: $("#videoQualityChips"),
  videoQualityHint: $("#videoQualityHint"),
  videoFormatGroup: $("#videoFormatGroup"),
  downloadVideoBtn: $("#downloadVideoBtn"),
  downloadVideoLabel: $("#downloadVideoLabel"),

  // Audio controls
  audioFormatGroup: $("#audioFormatGroup"),
  audioQualityChips: $("#audioQualityChips"),
  audioWavHint: $("#audioWavHint"),
  downloadAudioBtn: $("#downloadAudioBtn"),
  downloadAudioLabel: $("#downloadAudioLabel"),

  // Subtitle controls
  subLang: $("#subLang"),
  subFormatGroup: $("#subFormatGroup"),
  downloadSubBtn: $("#downloadSubBtn"),
  downloadSubLabel: $("#downloadSubLabel"),

  // Playlist controls
  playlistInfo: $("#playlistInfo"),
  playlistTitle: $("#playlistTitle"),
  playlistMeta: $("#playlistMeta"),
  playlistListBox: $("#playlistListBox"),
  playlistSelectBar: $("#playlistSelectBar"),
  playlistSelectAllLabel: $("#playlistSelectAllLabel"),
  playlistSelectAllCheckbox: $("#playlistSelectAllCheckbox"),
  playlistSelectCount: $("#playlistSelectCount"),
  playlistEntryList: $("#playlistEntryList"),
  playlistNone: $("#playlistNone"),
  playlistTypeGroup: $("#playlistTypeGroup"),
  cooldownInput: $("#cooldownInput"),
  cooldownDec: $("#cooldownDec"),
  cooldownInc: $("#cooldownInc"),
  playlistVideoOpts: $("#playlistVideoOpts"),
  playlistVideoQualityChips: $("#playlistVideoQualityChips"),
  playlistAudioOpts: $("#playlistAudioOpts"),
  playlistAudioFormatGroup: $("#playlistAudioFormatGroup"),
  playlistAudioQualityChips: $("#playlistAudioQualityChips"),
  playlistWavHint: $("#playlistWavHint"),
  playlistSubsOpts: $("#playlistSubsOpts"),
  playlistSubLang: $("#playlistSubLang"),
  playlistSubFormatGroup: $("#playlistSubFormatGroup"),
  downloadPlaylistBtn: $("#downloadPlaylistBtn"),
  downloadPlaylistLabel: $("#downloadPlaylistLabel"),
  stopPlaylistBtn: $("#stopPlaylistBtn"),

  // Jobs & progress
  activeJobsSection: $("#activeJobsSection"),
  activeJobsTitle: $("#activeJobsTitle"),
  activeJobsList: $("#activeJobsList"),
  progressSection: $("#progressSection"),
  playlistProgressLabel: $("#playlistProgressLabel"),
  playlistProgressText: $("#playlistProgressText"),
  progressStage: $("#progressStage"),
  progressPct: $("#progressPct"),
  segmentFill: $("#segmentFill"),
  progressSpeed: $("#progressSpeed"),
  progressEta: $("#progressEta"),
  stopBtn: $("#stopBtn"),

  // Collapsible Console Log
  consoleDrawer: $("#consoleDrawer"),
  consoleToggleBtn: $("#consoleToggleBtn"),
  consoleErrDot: $("#consoleErrDot"),
  consolePreview: $("#consolePreview"),
  consoleLogWrap: $("#consoleLogWrap"),
  consoleLog: $("#consoleLog"),
};

/* ------------------------------------------------------------------ */
/* UI selection state                                                  */
/* ------------------------------------------------------------------ */
const uiState = {
  videoHeight: null,
  videoHeightLabel: "",
  videoFormat: "mp4",
  audioFormat: "mp3",
  audioQuality: "best",
  subFormat: "srt",
  playlistType: "video",
  playlistVideoHeight: null,
  playlistVideoHeightLabel: "",
  playlistAudioFormat: "mp3",
  playlistAudioQuality: "best",
  playlistSubFormat: "srt",
  logOpen: false,
  connected: false,
};

let currentUrl = null;
let currentCacheKey = null;
let currentTabId = null;
let lastInfo = null;
let jobInFlight = false;
let currentJobId = null;
let probingInfo = false;
let probingPlaylist = false;
let playlistProbed = false;
let currentSettings = normalizeSettings(DEFAULT_SETTINGS);
const activeJobsMap = new Map();
const activeJobRows = new Map();
const systemDarkQuery = window.matchMedia("(prefers-color-scheme: dark)");

const PLAYLIST_PAGE_SIZE = 100;

let playlistState = {
  detected: false,
  info: null,
  entries: [],
  selectedIndices: new Set(),
  completedIndices: new Set(),
  lastToggledIndex: null,
  renderedCount: 0,
  running: false,
  currentIndex: -1,
  completedCount: 0,
};

let lastPlaylistClickShiftKey = false;

/* ------------------------------------------------------------------ */
/* Reusable Segmented & Chip Group Helpers                             */
/* ------------------------------------------------------------------ */
function setGroupValue(container, value) {
  if (!container) return;
  const btns = container.querySelectorAll("button[data-value]");
  btns.forEach((btn) => {
    const active = btn.dataset.value === String(value);
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  });
}

function bindStaticGroup(container, onSelect) {
  if (!container) return;
  container.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-value]");
    if (!btn || btn.disabled) return;
    const val = btn.dataset.value;
    setGroupValue(container, val);
    onSelect(val);
  });
}

function formatHeightChipLabel(h) {
  if (h >= 2160) return "4K";
  if (h >= 1440) return "1440p";
  return `${h}p`;
}

function formatHeightFullLabel(h) {
  return `${h}p${h >= 2160 ? " (4K)" : h >= 1440 ? " (2K)" : ""}`;
}

function renderQualityChips(container, heights, selectedHeight, onSelect, emptyText) {
  container.innerHTML = "";
  if (!heights || heights.length === 0) {
    const empty = document.createElement("div");
    empty.className = "chip-empty";
    empty.textContent = emptyText;
    container.appendChild(empty);
    return;
  }

  for (const h of heights) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "chip-btn";
    btn.dataset.value = String(h);
    btn.textContent = formatHeightChipLabel(h);
    btn.title = formatHeightFullLabel(h);
    const active = Number(selectedHeight) === h;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
    btn.addEventListener("click", () => {
      setGroupValue(container, String(h));
      onSelect(h, formatHeightFullLabel(h));
    });
    container.appendChild(btn);
  }
}

function pickPreferredHeight(heights, pref) {
  if (!heights || heights.length === 0) return null;
  if (!pref || pref === "best") return heights[0];
  const target = Number(pref);
  if (!Number.isFinite(target)) return heights[0];
  const exact = heights.find((h) => h === target);
  if (exact != null) return exact;
  const atOrBelow = heights.find((h) => h <= target);
  return atOrBelow != null ? atOrBelow : heights[heights.length - 1];
}

function setChipGroupDisabled(container, disabled) {
  if (!container) return;
  container.querySelectorAll("button[data-value]").forEach((btn) => {
    btn.disabled = disabled;
  });
}

/* ------------------------------------------------------------------ */
/* URL / Refresh helpers                                               */
/* ------------------------------------------------------------------ */
function isProbing() {
  return probingInfo || probingPlaylist;
}

function updateRefreshButton() {
  const isHttp = isValidHttpUrl(currentUrl);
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
  uiState.videoHeight = null;
  uiState.videoHeightLabel = "";
  uiState.playlistVideoHeight = null;
  uiState.playlistVideoHeightLabel = "";

  els.thumb.classList.add("hidden");
  els.thumb.removeAttribute("src");
  els.thumbPlaceholder.classList.remove("hidden");
  els.videoDuration.classList.add("hidden");
  els.videoDuration.textContent = "";
  els.videoTitle.textContent = "Probing current tab with yt-dlp…";
  els.videoMeta.textContent = "—";
  els.videoQualityHint.textContent = "";

  renderQualityChips(els.videoQualityChips, [], null, () => {}, "Probing video streams…");
  renderQualityChips(els.playlistVideoQualityChips, [], null, () => {}, "Probe a single video first…");

  els.subLang.innerHTML = '<option value="">Probing video…</option>';
  els.playlistSubLang.innerHTML = '<option value="">Probe a single video first…</option>';

  playlistState.detected = false;
  playlistState.info = null;
  playlistState.entries = [];
  playlistState.selectedIndices.clear();
  playlistState.completedIndices.clear();
  playlistState.lastToggledIndex = null;
  playlistState.renderedCount = 0;
  els.playlistDot.classList.add("hidden");
  els.playlistInfo.classList.add("hidden");
  els.playlistListBox.classList.add("hidden");
  els.playlistEntryList.innerHTML = "";
  els.playlistNone.classList.remove("hidden");
  els.playlistNone.textContent = "Probing playlist…";
  updatePlaylistSelectionUI();

  setJobInFlight(jobInFlight);
}

/* ------------------------------------------------------------------ */
/* Settings & Theme                                                    */
/* ------------------------------------------------------------------ */
function resolveThemeIsLight(settingsTheme, storedTheme) {
  if (storedTheme === "light" || storedTheme === "dark") {
    return storedTheme === "light";
  }
  if (settingsTheme === "light" || settingsTheme === "dark") {
    return settingsTheme === "light";
  }
  return !systemDarkQuery.matches;
}

function updateActionLabels() {
  els.downloadVideoLabel.textContent = `Download ${(uiState.videoFormat || "mp4").toUpperCase()}`;
  els.downloadAudioLabel.textContent = `Download ${(uiState.audioFormat || "mp3").toUpperCase()}`;
  els.downloadSubLabel.textContent = `Download ${(uiState.subFormat || "srt").toUpperCase()} Subtitles`;
}

function syncAudioWavState() {
  const isWav = uiState.audioFormat === "wav";
  els.audioWavHint.classList.toggle("hidden", !isWav);
  setChipGroupDisabled(els.audioQualityChips, isWav);

  const isPlWav = uiState.playlistAudioFormat === "wav";
  els.playlistWavHint.classList.toggle("hidden", !isPlWav);
  setChipGroupDisabled(els.playlistAudioQualityChips, isPlWav);
}

function applySettingsDefaults(settings) {
  uiState.videoFormat = settings.defaultVideoFormat;
  uiState.audioFormat = settings.defaultAudioFormat;
  uiState.audioQuality = settings.defaultAudioQuality;
  uiState.subFormat = settings.defaultSubFormat;
  uiState.playlistAudioFormat = settings.defaultAudioFormat;
  uiState.playlistAudioQuality = settings.defaultAudioQuality;
  uiState.playlistSubFormat = settings.defaultSubFormat;

  setGroupValue(els.videoFormatGroup, uiState.videoFormat);
  setGroupValue(els.audioFormatGroup, uiState.audioFormat);
  setGroupValue(els.audioQualityChips, uiState.audioQuality);
  setGroupValue(els.subFormatGroup, uiState.subFormat);
  setGroupValue(els.playlistAudioFormatGroup, uiState.playlistAudioFormat);
  setGroupValue(els.playlistAudioQualityChips, uiState.playlistAudioQuality);
  setGroupValue(els.playlistSubFormatGroup, uiState.playlistSubFormat);

  syncAudioWavState();
  updateActionLabels();
}

async function initTheme() {
  const stored = await chrome.storage.local.get(["retrotubeSettings", "retrotubeTheme"]);
  const hasStoredSettings = stored.retrotubeSettings && typeof stored.retrotubeSettings === "object";
  currentSettings = hasStoredSettings
    ? normalizeSettings(stored.retrotubeSettings)
    : normalizeSettings({
        ...DEFAULT_SETTINGS,
        theme:
          stored.retrotubeTheme === "dark" || stored.retrotubeTheme === "light"
            ? stored.retrotubeTheme
            : DEFAULT_SETTINGS.theme,
      });

  applySettingsDefaults(currentSettings);
  applyTheme(resolveThemeIsLight(currentSettings.theme, stored.retrotubeTheme));
}

function applyTheme(isLight) {
  document.body.classList.toggle("light-theme", isLight);
  els.themeToggle.setAttribute("aria-pressed", String(isLight));
}

systemDarkQuery.addEventListener("change", () => {
  if (currentSettings.theme === "system") {
    applyTheme(!systemDarkQuery.matches);
  }
});

els.themeToggle.addEventListener("click", async () => {
  const isLight = !document.body.classList.contains("light-theme");
  const nextTheme = isLight ? "light" : "dark";
  applyTheme(isLight);
  currentSettings = normalizeSettings({ ...currentSettings, theme: nextTheme });
  await chrome.storage.local.set({
    retrotubeTheme: nextTheme,
    retrotubeSettings: currentSettings,
  });
});

els.settingsBtn.addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  if (changes.retrotubeSettings) {
    currentSettings = normalizeSettings(changes.retrotubeSettings.newValue);
    const themeOverride = changes.retrotubeTheme ? changes.retrotubeTheme.newValue : undefined;
    applyTheme(resolveThemeIsLight(currentSettings.theme, themeOverride));
    if (!jobInFlight && !playlistState.running) {
      applySettingsDefaults(currentSettings);
      if (lastInfo && Array.isArray(lastInfo.video_heights) && lastInfo.video_heights.length > 0) {
        const heights = lastInfo.video_heights.slice().sort((a, b) => b - a);
        const preferred = pickPreferredHeight(heights, currentSettings.defaultVideoQuality);
        uiState.videoHeight = preferred;
        uiState.videoHeightLabel = preferred ? formatHeightFullLabel(preferred) : "";
        uiState.playlistVideoHeight = preferred;
        uiState.playlistVideoHeightLabel = uiState.videoHeightLabel;
        setGroupValue(els.videoQualityChips, String(preferred));
        setGroupValue(els.playlistVideoQualityChips, String(preferred));
      }
    }
    return;
  }
  if (changes.retrotubeTheme) {
    const t = changes.retrotubeTheme.newValue;
    const nextTheme = (t === "dark" || t === "light") ? t : "system";
    currentSettings = normalizeSettings({ ...currentSettings, theme: nextTheme });
    applyTheme(resolveThemeIsLight(nextTheme, t));
  }
});

/* ------------------------------------------------------------------ */
/* Bind 1-Click Segmented Controls & Chip Groups                       */
/* ------------------------------------------------------------------ */
bindStaticGroup(els.videoFormatGroup, (val) => {
  uiState.videoFormat = val;
  updateActionLabels();
});

bindStaticGroup(els.audioFormatGroup, (val) => {
  uiState.audioFormat = val;
  syncAudioWavState();
  updateActionLabels();
});

bindStaticGroup(els.audioQualityChips, (val) => {
  uiState.audioQuality = val;
});

bindStaticGroup(els.subFormatGroup, (val) => {
  uiState.subFormat = val;
  updateActionLabels();
});

bindStaticGroup(els.playlistTypeGroup, (val) => {
  uiState.playlistType = val;
  els.playlistVideoOpts.classList.toggle("hidden", val !== "video");
  els.playlistAudioOpts.classList.toggle("hidden", val !== "audio");
  els.playlistSubsOpts.classList.toggle("hidden", val !== "subtitles");
});

bindStaticGroup(els.playlistAudioFormatGroup, (val) => {
  uiState.playlistAudioFormat = val;
  syncAudioWavState();
});

bindStaticGroup(els.playlistAudioQualityChips, (val) => {
  uiState.playlistAudioQuality = val;
});

bindStaticGroup(els.playlistSubFormatGroup, (val) => {
  uiState.playlistSubFormat = val;
});

/* Cooldown Stepper */
function setCooldownValue(next) {
  const clamped = Math.max(0, Math.min(300, Math.round(next)));
  els.cooldownInput.value = String(clamped);
}
els.cooldownDec.addEventListener("click", () => {
  const cur = parseInt(els.cooldownInput.value, 10);
  setCooldownValue((Number.isFinite(cur) ? cur : 5) - 1);
});
els.cooldownInc.addEventListener("click", () => {
  const cur = parseInt(els.cooldownInput.value, 10);
  setCooldownValue((Number.isFinite(cur) ? cur : 5) + 1);
});

/* ------------------------------------------------------------------ */
/* Collapsible Console Log                                             */
/* ------------------------------------------------------------------ */
function setConsoleOpen(open) {
  uiState.logOpen = !!open;
  els.consoleDrawer.classList.toggle("open", uiState.logOpen);
  els.consoleToggleBtn.setAttribute("aria-expanded", String(uiState.logOpen));
  els.consoleLogWrap.classList.toggle("hidden", !uiState.logOpen);
  if (uiState.logOpen) {
    els.consoleErrDot.classList.add("hidden");
    els.consoleLog.scrollTop = els.consoleLog.scrollHeight;
  }
}

els.consoleToggleBtn.addEventListener("click", () => {
  setConsoleOpen(!uiState.logOpen);
});

function updateConsolePreview(rawLine) {
  if (!rawLine) return;
  const cleaned = String(rawLine).replace(/^\[[^\]]+\]\s*/, "").trim();
  els.consolePreview.textContent = cleaned || "Ready";
}

function renderLog(lines) {
  els.consoleLog.innerHTML = "";
  const slice = lines.slice(-60);
  for (const line of slice) {
    const div = document.createElement("div");
    if (/error/i.test(line)) div.className = "err";
    div.textContent = line;
    els.consoleLog.appendChild(div);
  }
  if (slice.length > 0) {
    updateConsolePreview(slice[slice.length - 1]);
  }
  els.consoleLog.scrollTop = els.consoleLog.scrollHeight;
}

function appendLog(line) {
  const isErr = /error/i.test(line);
  const full = `[${new Date().toLocaleTimeString()}] ${line}`;
  const div = document.createElement("div");
  if (isErr) div.className = "err";
  div.textContent = full;
  els.consoleLog.appendChild(div);
  els.consoleLog.scrollTop = els.consoleLog.scrollHeight;
  updateConsolePreview(line);
  if (isErr && !uiState.logOpen) {
    els.consoleErrDot.classList.remove("hidden");
  }
}

/* ------------------------------------------------------------------ */
/* Tabs & Keyboard Navigation                                          */
/* ------------------------------------------------------------------ */
function switchToTab(tabName) {
  els.tabs.forEach((b) => {
    const match = b.dataset.tab === tabName;
    b.classList.toggle("active", match);
    b.setAttribute("aria-selected", String(match));
  });
  els.panels.forEach((p) => p.classList.toggle("hidden", p.dataset.panel !== tabName));

  if (
    tabName === "playlist" &&
    !playlistProbed &&
    !probingPlaylist &&
    !playlistState.running &&
    isValidHttpUrl(currentUrl)
  ) {
    probingPlaylist = true;
    els.playlistInfo.classList.add("hidden");
    els.playlistListBox.classList.add("hidden");
    els.playlistNone.classList.remove("hidden");
    els.playlistNone.textContent = "Probing playlist…";
    send("probe_playlist", { url: currentUrl });
    updateRefreshButton();
  }
}

els.tabs.forEach((btn, idx) => {
  btn.addEventListener("click", () => switchToTab(btn.dataset.tab));
  btn.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    e.preventDefault();
    const dir = e.key === "ArrowRight" ? 1 : -1;
    const nextIdx = (idx + dir + els.tabs.length) % els.tabs.length;
    els.tabs[nextIdx].focus();
    switchToTab(els.tabs[nextIdx].dataset.tab);
  });
});

/* ------------------------------------------------------------------ */
/* Connection status                                                   */
/* ------------------------------------------------------------------ */
function openSetupHelp() {
  chrome.tabs.create({ url: chrome.runtime.getURL("help.html") });
}

function setConnected(connected) {
  uiState.connected = !!connected;
  els.connPill.classList.toggle("online", uiState.connected);
  els.connPill.classList.toggle("offline", !uiState.connected);
  els.connText.textContent = uiState.connected ? "Online" : "Offline";
  els.connPill.title = uiState.connected
    ? "Native bridge connected"
    : "Native bridge not detected — click for setup help";
  els.offlineBanner.classList.toggle("hidden", uiState.connected);
}

els.connPill.addEventListener("click", () => {
  if (!uiState.connected) openSetupHelp();
});
els.helpBtn.addEventListener("click", openSetupHelp);

/* ------------------------------------------------------------------ */
/* Playlist helpers                                                    */
/* ------------------------------------------------------------------ */
function getSelectedPlaylistIndices() {
  return normalizePlaylistSelection(
    Array.from(playlistState.selectedIndices),
    playlistState.entries.length
  );
}

function persistPlaylistSelection() {
  if (!isValidHttpUrl(currentUrl) || !playlistState.detected || playlistState.entries.length === 0) {
    return;
  }
  const total = playlistState.entries.length;
  const selected = getSelectedPlaylistIndices();
  chrome.runtime.sendMessage({
    cmd: "set_playlist_selection",
    url: currentUrl,
    selectedIndices: selected.length === total ? null : selected,
  }).catch(() => {});
}

function updatePlaylistSelectionUI() {
  const total = playlistState.entries.length;
  const selectedCount = playlistState.selectedIndices.size;
  const hasEntries = playlistState.detected && total > 0;
  const locked = playlistState.running;

  const allSelected = hasEntries && selectedCount >= total;
  const someSelected = hasEntries && selectedCount > 0 && selectedCount < total;

  els.playlistListBox.classList.toggle("hidden", !hasEntries);
  els.playlistSelectCount.textContent = `${selectedCount} / ${total}`;
  els.playlistSelectCount.classList.toggle("has-selection", hasEntries && selectedCount > 0);
  els.playlistSelectAllLabel.classList.toggle("is-locked", !hasEntries || locked);
  els.playlistSelectAllCheckbox.checked = allSelected;
  els.playlistSelectAllCheckbox.indeterminate = someSelected;
  els.playlistSelectAllCheckbox.disabled = !hasEntries || locked;
  els.playlistSelectAllCheckbox.title = allSelected ? "Unselect all" : "Select all";
  els.playlistSelectAllCheckbox.setAttribute(
    "aria-label",
    allSelected ? "Unselect all videos" : "Select all videos"
  );

  if (!hasEntries) {
    els.downloadPlaylistLabel.textContent = "Download Playlist";
  } else if (selectedCount === 0) {
    els.downloadPlaylistLabel.textContent = "Select Videos to Download";
  } else if (selectedCount === total) {
    els.downloadPlaylistLabel.textContent = `Download Playlist (${total})`;
  } else {
    els.downloadPlaylistLabel.textContent = `Download Selected (${selectedCount}/${total})`;
  }

  els.downloadPlaylistBtn.disabled = jobInFlight || !hasEntries || selectedCount === 0;
}

function syncRenderedPlaylistCheckboxes() {
  const locked = playlistState.running;
  const rows = els.playlistEntryList.querySelectorAll(".playlist-entry");
  rows.forEach((row) => {
    const idx = Number(row.dataset.index);
    if (!Number.isFinite(idx)) return;
    const isSelected = playlistState.selectedIndices.has(idx);
    const cb = row.querySelector(".entry-checkbox");
    if (cb) {
      cb.checked = isSelected;
      cb.disabled = locked;
    }
    row.classList.toggle("entry-unselected", !isSelected);
    row.classList.toggle("entry-locked", locked);
  });
}

function selectAllPlaylistEntries() {
  if (playlistState.running || playlistState.entries.length === 0) return;
  for (let i = 0; i < playlistState.entries.length; i++) {
    playlistState.selectedIndices.add(i);
  }
  playlistState.lastToggledIndex = null;
  syncRenderedPlaylistCheckboxes();
  updatePlaylistSelectionUI();
  persistPlaylistSelection();
}

function unselectAllPlaylistEntries() {
  if (playlistState.running || playlistState.entries.length === 0) return;
  playlistState.selectedIndices.clear();
  playlistState.lastToggledIndex = null;
  syncRenderedPlaylistCheckboxes();
  updatePlaylistSelectionUI();
  persistPlaylistSelection();
}

els.playlistSelectAllCheckbox.addEventListener("change", () => {
  if (playlistState.running || playlistState.entries.length === 0) {
    updatePlaylistSelectionUI();
    return;
  }
  if (els.playlistSelectAllCheckbox.checked) {
    selectAllPlaylistEntries();
  } else {
    unselectAllPlaylistEntries();
  }
});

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

function createPlaylistEntryRow(entry, index) {
  const row = document.createElement("label");
  row.className = "playlist-entry";
  row.dataset.index = String(index);

  const isSelected = playlistState.selectedIndices.has(index);
  const locked = playlistState.running;
  if (!isSelected) row.classList.add("entry-unselected");
  if (locked) row.classList.add("entry-locked");

  if (playlistState.running) {
    if (playlistState.completedIndices.has(index)) {
      row.classList.add("entry-done");
    } else if (index === playlistState.currentIndex) {
      row.classList.add("entry-current");
    }
  }

  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.className = "entry-checkbox";
  checkbox.checked = isSelected;
  checkbox.disabled = locked;
  checkbox.setAttribute("aria-label", `Select ${entry.title || `Video ${index + 1}`}`);

  row.addEventListener("pointerdown", (e) => {
    lastPlaylistClickShiftKey = !!e.shiftKey;
  });

  checkbox.addEventListener("change", () => {
    const useShiftRange = lastPlaylistClickShiftKey;
    lastPlaylistClickShiftKey = false;

    if (playlistState.running) {
      checkbox.checked = playlistState.selectedIndices.has(index);
      return;
    }

    const nextChecked = checkbox.checked;
    if (
      useShiftRange &&
      playlistState.lastToggledIndex !== null &&
      playlistState.lastToggledIndex !== index
    ) {
      const start = Math.min(playlistState.lastToggledIndex, index);
      const end = Math.max(playlistState.lastToggledIndex, index);
      for (let i = start; i <= end; i++) {
        if (nextChecked) playlistState.selectedIndices.add(i);
        else playlistState.selectedIndices.delete(i);
      }
      syncRenderedPlaylistCheckboxes();
    } else {
      if (nextChecked) playlistState.selectedIndices.add(index);
      else playlistState.selectedIndices.delete(index);
      row.classList.toggle("entry-unselected", !nextChecked);
    }

    playlistState.lastToggledIndex = index;
    updatePlaylistSelectionUI();
    persistPlaylistSelection();
  });

  const idxSpan = document.createElement("span");
  idxSpan.className = "entry-index";
  idxSpan.textContent = String(index + 1).padStart(2, "0");

  const titleSpan = document.createElement("span");
  titleSpan.className = "entry-title";
  titleSpan.textContent = entry.title || `Video ${index + 1}`;
  titleSpan.title = entry.title || "";

  const durSpan = document.createElement("span");
  durSpan.className = "entry-duration";
  durSpan.textContent = entry.duration_string || "";

  row.appendChild(checkbox);
  row.appendChild(idxSpan);
  row.appendChild(titleSpan);
  row.appendChild(durSpan);
  return row;
}

function renderNextPlaylistChunk() {
  const existingMore = els.playlistEntryList.querySelector(".playlist-show-more");
  if (existingMore) existingMore.remove();

  const entries = playlistState.entries;
  const start = playlistState.renderedCount;
  const end = Math.min(entries.length, start + PLAYLIST_PAGE_SIZE);
  if (start >= end) return;

  const frag = document.createDocumentFragment();
  for (let i = start; i < end; i++) {
    frag.appendChild(createPlaylistEntryRow(entries[i], i));
  }
  playlistState.renderedCount = end;

  const remaining = entries.length - end;
  if (remaining > 0) {
    const moreBtn = document.createElement("button");
    moreBtn.type = "button";
    moreBtn.className = "retro-btn ghost playlist-show-more";
    moreBtn.style.width = "100%";
    moreBtn.style.minHeight = "30px";
    moreBtn.style.padding = "5px 10px";
    moreBtn.style.border = "none";
    moreBtn.style.borderTop = "1px solid var(--border)";
    moreBtn.style.borderRadius = "0";
    moreBtn.style.fontSize = "var(--text-sm)";
    moreBtn.textContent = `Show more (${remaining} remaining)`;
    moreBtn.addEventListener("click", () => {
      renderNextPlaylistChunk();
    });
    frag.appendChild(moreBtn);
  }

  els.playlistEntryList.appendChild(frag);
}

function renderPlaylistEntries(entries, savedSelection = null) {
  playlistState.entries = Array.isArray(entries) ? entries : [];
  playlistState.selectedIndices = new Set(
    normalizePlaylistSelection(savedSelection, playlistState.entries.length)
  );
  playlistState.lastToggledIndex = null;
  playlistState.renderedCount = 0;
  playlistState.detected = true;
  els.playlistEntryList.innerHTML = "";

  if (playlistState.entries.length === 0) {
    els.playlistDot.classList.add("hidden");
    els.playlistListBox.classList.add("hidden");
    els.playlistNone.classList.remove("hidden");
    els.playlistNone.textContent = "No videos found in this playlist.";
    updatePlaylistSelectionUI();
    return;
  }

  els.playlistListBox.classList.remove("hidden");
  els.playlistNone.classList.add("hidden");
  els.playlistDot.classList.remove("hidden");
  renderNextPlaylistChunk();
  updatePlaylistSelectionUI();
}

function updatePlaylistEntryStates(currentIndex, completedIndices) {
  const items = els.playlistEntryList.querySelectorAll(".playlist-entry");
  if (!items || items.length === 0) return;
  const completedSet = completedIndices instanceof Set
    ? completedIndices
    : new Set(Array.isArray(completedIndices) ? completedIndices : []);
  items.forEach((item) => {
    const idx = Number(item.dataset.index);
    if (!Number.isFinite(idx)) return;
    item.classList.remove("entry-done", "entry-current");
    if (completedSet.has(idx)) {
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
  if (Array.isArray(data.completedIndices)) {
    playlistState.completedIndices = new Set(data.completedIndices);
  }
  if (Array.isArray(data.selectedIndices) && playlistState.entries.length > 0) {
    playlistState.selectedIndices = new Set(
      normalizePlaylistSelection(data.selectedIndices, playlistState.entries.length)
    );
  }

  els.playlistProgressLabel.classList.remove("hidden");
  els.playlistProgressText.textContent = `Playlist queue: ${completedCount} / ${totalCount} complete`;

  syncRenderedPlaylistCheckboxes();
  updatePlaylistEntryStates(currentIndex, playlistState.completedIndices);
  updatePlaylistSelectionUI();

  els.downloadPlaylistBtn.classList.add("hidden");
  els.stopPlaylistBtn.classList.remove("hidden");
  els.stopPlaylistBtn.disabled = false;
}

function hidePlaylistProgress() {
  playlistState.running = false;
  playlistState.currentIndex = -1;
  playlistState.completedIndices.clear();
  els.playlistProgressLabel.classList.add("hidden");
  els.downloadPlaylistBtn.classList.remove("hidden");
  els.stopPlaylistBtn.classList.add("hidden");
  const items = els.playlistEntryList.querySelectorAll(".playlist-entry");
  items.forEach((item) => item.classList.remove("entry-done", "entry-current"));
  syncRenderedPlaylistCheckboxes();
  updatePlaylistSelectionUI();
}

/* ------------------------------------------------------------------ */
/* Video info / quality population                                     */
/* ------------------------------------------------------------------ */
function renderInfo(info) {
  lastInfo = info;

  els.videoTitle.textContent = info.title || currentUrl;

  if (info.duration_string) {
    els.videoDuration.textContent = info.duration_string;
    els.videoDuration.classList.remove("hidden");
  } else {
    els.videoDuration.classList.add("hidden");
  }

  const heights = (info.video_heights || []).slice().sort((a, b) => b - a);
  const metaBits = [];
  if (info.extractor) metaBits.push(info.extractor);
  if (heights.length > 0) metaBits.push(`Up to ${formatHeightChipLabel(heights[0])}`);
  else if (info.duration_string) metaBits.push(info.duration_string);
  els.videoMeta.textContent = metaBits.join(" · ") || "—";

  if (info.thumbnail && isValidHttpUrl(info.thumbnail)) {
    els.thumb.src = info.thumbnail;
    els.thumb.classList.remove("hidden");
    els.thumbPlaceholder.classList.add("hidden");
  } else {
    els.thumb.removeAttribute("src");
    els.thumb.classList.add("hidden");
    els.thumbPlaceholder.classList.remove("hidden");
  }

  // Video qualities (main + playlist chips)
  const preferred = pickPreferredHeight(heights, currentSettings.defaultVideoQuality);
  uiState.videoHeight = preferred;
  uiState.videoHeightLabel = preferred ? formatHeightFullLabel(preferred) : "";
  uiState.playlistVideoHeight = preferred;
  uiState.playlistVideoHeightLabel = uiState.videoHeightLabel;
  els.videoQualityHint.textContent = heights.length > 0 ? `${heights.length} streams` : "";

  renderQualityChips(
    els.videoQualityChips,
    heights,
    uiState.videoHeight,
    (h, label) => {
      uiState.videoHeight = h;
      uiState.videoHeightLabel = label;
    },
    "No video streams found"
  );

  renderQualityChips(
    els.playlistVideoQualityChips,
    heights,
    uiState.playlistVideoHeight,
    (h, label) => {
      uiState.playlistVideoHeight = h;
      uiState.playlistVideoHeightLabel = label;
    },
    "No video streams found"
  );

  els.downloadVideoBtn.disabled = heights.length === 0;

  // Subtitle languages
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

  // Playlist subtitle languages
  els.playlistSubLang.innerHTML = "";
  if (subs.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "No subtitles available";
    els.playlistSubLang.appendChild(opt);
  } else {
    for (const s of subs) {
      const opt = document.createElement("option");
      opt.value = JSON.stringify({ lang: s.lang, auto: s.auto });
      opt.textContent = `${s.name}${s.auto ? " (auto)" : ""}`;
      els.playlistSubLang.appendChild(opt);
    }
  }

  els.downloadAudioBtn.disabled = false;
}

/* ------------------------------------------------------------------ */
/* Progress                                                            */
/* ------------------------------------------------------------------ */
function setJobInFlight(inFlight) {
  jobInFlight = inFlight;
  els.downloadVideoBtn.disabled = inFlight || !lastInfo || (lastInfo.video_heights || []).length === 0;
  els.downloadAudioBtn.disabled = inFlight || !lastInfo;
  els.downloadSubBtn.disabled = inFlight || !lastInfo || (lastInfo.subtitles || []).length === 0;
  els.stopBtn.disabled = !inFlight;

  const canPlaylistDownload =
    playlistState.detected &&
    playlistState.entries.length > 0 &&
    playlistState.selectedIndices.size > 0;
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
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m ${String(s).padStart(2, "0")}s`;
  if (m > 0) return `${m}m ${String(s).padStart(2, "0")}s`;
  return `${s}s`;
}

function formatStageLabel(raw) {
  const s = String(raw || "working").trim().toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function renderProgress(p) {
  els.progressSection.classList.remove("hidden");
  const stopping = p.stage === "stopping";
  const pct = typeof p.percent === "number" ? Math.max(0, Math.min(100, p.percent)) : null;
  els.progressStage.textContent = stopping ? "Stopping…" : formatStageLabel(p.stage || p.status || "downloading");
  if (pct != null) {
    els.progressPct.textContent = `${pct.toFixed(1)}%`;
    els.segmentFill.style.width = `${pct}%`;
  }
  els.progressSpeed.textContent = !stopping && p.speed ? p.speed : "";
  const etaText = !stopping ? formatEta(p.eta) : "";
  els.progressEta.textContent = etaText ? `ETA ${etaText}` : "";
}

function hideProgress() {
  els.progressSection.classList.add("hidden");
}

/* ------------------------------------------------------------------ */
/* Active concurrent / on-page background jobs                         */
/* ------------------------------------------------------------------ */
function formatJobKindBadge(kind) {
  if (!kind) return "DL";
  const k = String(kind).toLowerCase();
  if (k.includes("sub")) return "SUB";
  if (k.includes("audio")) return "AUD";
  if (k.includes("video")) return "VID";
  return k.slice(0, 3).toUpperCase();
}

function deriveJobLabel(job) {
  if (job.title) return job.title;
  if (job.url) {
    try {
      const u = new URL(job.url);
      return u.hostname + (u.pathname.length > 1 ? u.pathname : "");
    } catch (e) {
      return job.url;
    }
  }
  return "Background download";
}

function syncActiveJobsMap(activeJobs) {
  if (!activeJobs || typeof activeJobs !== "object") return;
  const jobs = Array.isArray(activeJobs) ? activeJobs : Object.values(activeJobs);
  const nextIds = new Set();
  for (const job of jobs) {
    if (!job || !job.id) continue;
    nextIds.add(job.id);
    upsertActiveJobFromState(job);
  }
  for (const id of Array.from(activeJobsMap.keys())) {
    if (!nextIds.has(id)) activeJobsMap.delete(id);
  }
}

function upsertActiveJobFromState(job) {
  if (!job || !job.id) return;
  const p = job.progress || {};
  activeJobsMap.set(job.id, {
    id: job.id,
    kind: job.kind || "",
    title: job.title || "",
    url: job.url || "",
    tabId: job.tabId ?? null,
    status: job.status || p.status || "working",
    stage: p.stage || p.status || job.status || "downloading",
    percent: typeof p.percent === "number" ? Math.max(0, Math.min(100, p.percent)) : null,
  });
}

function upsertActiveJobFromProgress(data) {
  if (!data || !data.id) return;
  const metaFromBroadcast =
    data.activeJobs && !Array.isArray(data.activeJobs) ? data.activeJobs[data.id] : null;
  if (metaFromBroadcast) upsertActiveJobFromState(metaFromBroadcast);
  const existing = activeJobsMap.get(data.id) || {
    id: data.id,
    kind: data.kind || "",
    title: data.title || "",
    url: data.url || "",
    tabId: data._isOverlayJob ? (data.tabId ?? 0) : (data.tabId ?? null),
  };
  existing.status = data.status || existing.status || "working";
  existing.stage = data.stage || data.status || existing.stage || "downloading";
  if (typeof data.percent === "number") {
    existing.percent = Math.max(0, Math.min(100, data.percent));
  }
  if (data.title) existing.title = data.title;
  if (data.kind) existing.kind = data.kind;
  activeJobsMap.set(data.id, existing);
}

function createActiveJobRow(jobId) {
  const row = document.createElement("div");
  row.className = "active-job-row";
  row.dataset.jobId = jobId;

  const top = document.createElement("div");
  top.className = "active-job-top";

  const badge = document.createElement("span");
  badge.className = "active-job-badge";

  const label = document.createElement("span");
  label.className = "active-job-label";

  const pct = document.createElement("span");
  pct.className = "active-job-pct";

  const stopBtn = document.createElement("button");
  stopBtn.type = "button";
  stopBtn.className = "active-job-stop";
  stopBtn.textContent = "\u25a0";
  stopBtn.title = "Cancel this download";
  stopBtn.setAttribute("aria-label", "Cancel download");
  stopBtn.addEventListener("click", () => {
    stopBtn.disabled = true;
    chrome.runtime.sendMessage({ cmd: "cancel_job", id: uid(), jobId });
  });

  top.appendChild(badge);
  top.appendChild(label);
  top.appendChild(pct);
  top.appendChild(stopBtn);

  const bar = document.createElement("div");
  bar.className = "active-job-bar";
  const fill = document.createElement("div");
  fill.className = "active-job-fill";
  bar.appendChild(fill);

  row.appendChild(top);
  row.appendChild(bar);
  return { row, badge, label, pct, fill, stopBtn };
}

function renderActiveJobs() {
  const secondary = [];
  for (const job of activeJobsMap.values()) {
    if (currentJobId && job.id === currentJobId) continue;
    if (playlistState.running && job.tabId == null) continue;
    secondary.push(job);
  }

  const secondaryIds = new Set(secondary.map((j) => j.id));
  for (const [id, refs] of activeJobRows.entries()) {
    if (!secondaryIds.has(id)) {
      refs.row.remove();
      activeJobRows.delete(id);
    }
  }

  if (secondary.length === 0) {
    els.activeJobsSection.classList.add("hidden");
    return;
  }

  els.activeJobsSection.classList.remove("hidden");
  const titleText =
    secondary.length === 1
      ? "Active on-page download (1)"
      : `Active on-page downloads (${secondary.length})`;
  if (els.activeJobsTitle.textContent !== titleText) {
    els.activeJobsTitle.textContent = titleText;
  }

  for (const job of secondary) {
    let refs = activeJobRows.get(job.id);
    if (!refs) {
      refs = createActiveJobRow(job.id);
      activeJobRows.set(job.id, refs);
      els.activeJobsList.appendChild(refs.row);
    }

    const badgeText = formatJobKindBadge(job.kind);
    const labelText = deriveJobLabel(job);
    const isStopping = job.stage === "stopping" || job.status === "stopping";
    const pctText = isStopping
      ? "Stopping…"
      : job.percent != null
        ? `${job.percent.toFixed(0)}%`
        : formatStageLabel(job.stage || "run");
    const fillWidth = `${job.percent != null ? job.percent : 0}%`;

    if (refs.badge.textContent !== badgeText) refs.badge.textContent = badgeText;
    if (refs.label.textContent !== labelText) {
      refs.label.textContent = labelText;
      refs.label.title = labelText;
    }
    if (refs.pct.textContent !== pctText) refs.pct.textContent = pctText;
    if (refs.fill.style.width !== fillWidth) refs.fill.style.width = fillWidth;
    if (isStopping && !refs.stopBtn.disabled) refs.stopBtn.disabled = true;
  }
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
      if (msg.data._cacheKey && currentCacheKey && msg.data._cacheKey !== currentCacheKey) break;
      probingInfo = false;
      renderInfo(msg.data);
      setJobInFlight(jobInFlight);
      break;
    case "active_jobs":
      if (msg.data && msg.data.activeJobs) {
        syncActiveJobsMap(msg.data.activeJobs);
        renderActiveJobs();
      }
      break;
    case "progress": {
      const jobId = msg.data?.id || null;
      if (msg.data && msg.data.activeJobs) syncActiveJobsMap(msg.data.activeJobs);
      const knownJob = jobId ? activeJobsMap.get(jobId) : null;
      const isOverlayJob = Boolean(msg.data?._isOverlayJob || (knownJob && knownJob.tabId != null));
      const isSecondaryOnPage = !!(isOverlayJob && jobId !== currentJobId);
      const isUnrelatedConcurrent = !!(jobId && currentJobId && jobId !== currentJobId && !playlistState.running);
      const isBackgroundWhileIdle = !!(jobId && !currentJobId && !playlistState.running);

      if (isSecondaryOnPage || isUnrelatedConcurrent || isBackgroundWhileIdle) {
        upsertActiveJobFromProgress(msg.data);
        renderActiveJobs();
      } else {
        setJobInFlight(true);
        renderProgress(msg.data);
        renderActiveJobs();
      }
      break;
    }
    case "finished": {
      const jobId = msg.data?.id || null;
      const knownJob = jobId ? activeJobsMap.get(jobId) : null;
      const isOverlayJob = Boolean(msg.data?._isOverlayJob || (knownJob && knownJob.tabId != null));
      const isSecondary = !!(jobId && jobId !== currentJobId && (isOverlayJob || !playlistState.running));
      if (msg.data && msg.data.activeJobs) syncActiveJobsMap(msg.data.activeJobs);
      if (jobId) activeJobsMap.delete(jobId);
      renderActiveJobs();
      if (!isSecondary) {
        setJobInFlight(false);
        hideProgress();
      }
      appendLog(`✔ Saved: ${msg.data.filepath || "done"}`);
      break;
    }
    case "cancelled": {
      const jobId = msg.data?.id || null;
      const knownJob = jobId ? activeJobsMap.get(jobId) : null;
      const isOverlayJob = Boolean(msg.data?._isOverlayJob || (knownJob && knownJob.tabId != null));
      const isSecondary = !!(jobId && jobId !== currentJobId && (isOverlayJob || !playlistState.running));
      if (msg.data && msg.data.activeJobs) syncActiveJobsMap(msg.data.activeJobs);
      if (jobId) activeJobsMap.delete(jobId);
      renderActiveJobs();
      if (!isSecondary) {
        setJobInFlight(false);
        hideProgress();
      }
      appendLog(`⏹ ${msg.data.message || "Download cancelled and removed."}`);
      break;
    }
    case "error": {
      if (msg.data._probeKind) {
        if (!msg.data._cacheKey || msg.data._cacheKey === currentCacheKey) {
          if (msg.data._probeKind === "info") {
            probingInfo = false;
            if (!lastInfo) {
              els.videoTitle.textContent = "Could not probe this page";
              els.videoMeta.textContent = "Click refresh to try again";
              renderQualityChips(els.videoQualityChips, [], null, () => {}, "Probe failed — click refresh");
            }
          } else if (msg.data._probeKind === "playlist") {
            probingPlaylist = false;
            playlistProbed = true;
            if (!playlistState.detected) {
              els.playlistNone.classList.remove("hidden");
              els.playlistNone.textContent = "Could not probe playlist. Click refresh to retry.";
            }
          }
          updateRefreshButton();
        }
        appendLog(`ERROR: ${msg.data.message}`);
        break;
      }
      const jobId = msg.data?.id || null;
      const knownJob = jobId ? activeJobsMap.get(jobId) : null;
      const isOverlayJob = Boolean(msg.data?._isOverlayJob || (knownJob && knownJob.tabId != null));
      const isSecondary = !!(jobId && jobId !== currentJobId && (isOverlayJob || !playlistState.running));
      if (msg.data && msg.data.activeJobs) syncActiveJobsMap(msg.data.activeJobs);
      if (jobId) activeJobsMap.delete(jobId);
      renderActiveJobs();
      if (!isSecondary) {
        setJobInFlight(false);
        hideProgress();
      }
      appendLog(`ERROR: ${msg.data.message}`);
      break;
    }
    case "playlist_info":
      if (msg.data._cacheKey && currentCacheKey && msg.data._cacheKey !== currentCacheKey) break;
      probingPlaylist = false;
      playlistProbed = true;
      if (msg.data.is_playlist === false) {
        playlistState.detected = false;
        playlistState.entries = [];
        playlistState.selectedIndices.clear();
        playlistState.completedIndices.clear();
        playlistState.lastToggledIndex = null;
        els.playlistDot.classList.add("hidden");
        els.playlistInfo.classList.add("hidden");
        els.playlistListBox.classList.add("hidden");
        els.playlistNone.classList.remove("hidden");
        els.playlistNone.textContent = "This URL is not a playlist.";
        updatePlaylistSelectionUI();
      } else {
        renderPlaylistInfo(msg.data);
        renderPlaylistEntries(msg.data.entries || []);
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
  if (!currentUrl || jobInFlight || !uiState.videoHeight) return;
  const height = Number(uiState.videoHeight);
  const label = uiState.videoHeightLabel || formatHeightFullLabel(height);
  const videoFormat = uiState.videoFormat || "mp4";
  currentJobId = uid();
  setJobInFlight(true);
  chrome.runtime.sendMessage({
    cmd: "download_video",
    id: currentJobId,
    url: currentUrl,
    height,
    heightLabel: label,
    videoFormat,
  });
});

els.downloadAudioBtn.addEventListener("click", () => {
  if (!currentUrl || jobInFlight) return;
  currentJobId = uid();
  setJobInFlight(true);
  chrome.runtime.sendMessage({
    cmd: "download_audio",
    id: currentJobId,
    url: currentUrl,
    format: uiState.audioFormat,
    quality: uiState.audioQuality,
  });
});

els.downloadSubBtn.addEventListener("click", () => {
  if (!currentUrl || jobInFlight) return;
  let parsed = { lang: "en", auto: false };
  try { parsed = JSON.parse(els.subLang.value); } catch (e) {}
  currentJobId = uid();
  setJobInFlight(true);
  chrome.runtime.sendMessage({
    cmd: "download_subtitle",
    id: currentJobId,
    url: currentUrl,
    lang: parsed.lang,
    auto: parsed.auto,
    subFormat: uiState.subFormat,
  });
});

els.stopBtn.addEventListener("click", () => {
  if (playlistState.running) {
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

els.downloadPlaylistBtn.addEventListener("click", async () => {
  const selectedIndices = getSelectedPlaylistIndices();
  if (!playlistState.detected || playlistState.running || selectedIndices.length === 0) return;

  const downloadType = uiState.playlistType;
  const cooldownSeconds = Math.max(0, parseInt(els.cooldownInput.value, 10) || 5);

  let downloadOpts = {};
  if (downloadType === "video") {
    const height = Number(uiState.playlistVideoHeight);
    const label = uiState.playlistVideoHeightLabel || formatHeightFullLabel(height);
    if (!height) {
      appendLog("ERROR: Select a quality before downloading");
      return;
    }
    downloadOpts = { height, height_label: label };
  } else if (downloadType === "audio") {
    downloadOpts = {
      format: uiState.playlistAudioFormat,
      quality: uiState.playlistAudioQuality,
    };
  } else if (downloadType === "subtitles") {
    let parsedSub = { lang: "en", auto: false };
    try { parsedSub = JSON.parse(els.playlistSubLang.value); } catch (e) {}
    if (!parsedSub.lang) {
      appendLog("ERROR: Select a subtitle language before downloading");
      return;
    }
    downloadOpts = {
      sub_lang: parsedSub.lang,
      sub_format: uiState.playlistSubFormat,
      sub_auto: !!parsedSub.auto,
    };
  }

  playlistState.running = true;
  playlistState.completedIndices.clear();
  playlistState.currentIndex = -1;
  playlistState.completedCount = 0;
  syncRenderedPlaylistCheckboxes();
  updatePlaylistSelectionUI();

  els.downloadPlaylistBtn.classList.add("hidden");
  els.stopPlaylistBtn.classList.remove("hidden");
  els.stopPlaylistBtn.disabled = false;

  setJobInFlight(true);
  appendLog(
    `Starting playlist download: ${selectedIndices.length}/${playlistState.entries.length} videos, ${cooldownSeconds}s cooldown`
  );

  const res = await chrome.runtime.sendMessage({
    cmd: "start_playlist",
    url: currentUrl,
    downloadType,
    downloadOpts,
    cooldownSeconds,
    selectedIndices,
  });
  if (res && res.ok === false) {
    hidePlaylistProgress();
    setJobInFlight(false);
    appendLog(`ERROR: ${res.error || "Could not start playlist download."}`);
  }
});

els.refreshBtn.addEventListener("click", async () => {
  if (!isValidHttpUrl(currentUrl)) return;
  if (isProbing() || jobInFlight || playlistState.running) return;

  probingInfo = true;
  probingPlaylist = true;
  playlistProbed = false;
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

/* ------------------------------------------------------------------ */
/* Boot                                                                */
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

    const runningOnThisPage = !!(
      state.playlist &&
      state.playlist.status === "running" &&
      normalizeCacheUrl(state.playlist.url) === currentCacheKey &&
      state.playlist.entries.length > 0
    );
    if (runningOnThisPage) {
      playlistProbed = true;
      const activeSelection =
        Array.isArray(state.playlist.selectedIndices) && state.playlist.selectedIndices.length > 0
          ? state.playlist.selectedIndices
          : null;
      const queueIndices = normalizePlaylistSelection(activeSelection, state.playlist.entries.length);
      playlistState.running = true;
      playlistState.currentIndex = state.playlist.currentIndex;
      playlistState.completedCount = state.playlist.completedCount;
      playlistState.completedIndices = new Set(
        Array.isArray(state.playlist.completedIndices) ? state.playlist.completedIndices : []
      );
      renderPlaylistInfo(state.playlist.info);
      renderPlaylistEntries(state.playlist.entries, queueIndices);
      showPlaylistProgress({
        currentIndex: state.playlist.currentIndex,
        completedCount: state.playlist.completedCount,
        completedIndices: Array.from(playlistState.completedIndices),
        selectedIndices: queueIndices,
        totalCount: queueIndices.length,
        status: "running",
      });
      setJobInFlight(true);
      switchToTab("playlist");
    } else if (cachedPage && cachedPage.playlist) {
      playlistProbed = true;
      if (cachedPage.playlist.is_playlist) {
        renderPlaylistInfo(cachedPage.playlist.info);
        renderPlaylistEntries(cachedPage.playlist.entries || [], cachedPage.playlistSelection);
        switchToTab("playlist");
      } else {
        playlistState.detected = false;
        playlistState.entries = [];
        playlistState.selectedIndices.clear();
        els.playlistDot.classList.add("hidden");
        els.playlistListBox.classList.add("hidden");
        els.playlistNone.classList.remove("hidden");
        els.playlistNone.textContent = "This URL is not a playlist.";
        updatePlaylistSelectionUI();
      }
    }

    if (cachedPage && cachedPage.info) {
      renderInfo(cachedPage.info);
    }

    if (state.activeJobs && typeof state.activeJobs === "object") {
      syncActiveJobsMap(state.activeJobs);
    }

    const primaryActiveJob =
      state.currentJobId && state.activeJobs && !Array.isArray(state.activeJobs)
        ? state.activeJobs[state.currentJobId]
        : null;
    const currentIsOnPage = !!(primaryActiveJob && primaryActiveJob.tabId != null);

    if (state.currentJobId && !currentIsOnPage) {
      currentJobId = state.currentJobId;
      setJobInFlight(true);
      if (state.progress) renderProgress(state.progress);
    }

    renderActiveJobs();
  }

  if (!isValidHttpUrl(currentUrl)) {
    els.videoTitle.textContent = "Open a video page first";
    els.videoMeta.textContent = "This tab has no http(s) URL to probe";
    renderQualityChips(els.videoQualityChips, [], null, () => {}, "Navigate to a video page to start");
    updateRefreshButton();
    return;
  }

  const hasCachedInfo = !!(cachedPage && cachedPage.info);
  const hasCachedPlaylist = !!(cachedPage && cachedPage.playlist);
  const isPlaylistRunningHere = !!(
    state?.playlist?.status === "running" &&
    normalizeCacheUrl(state.playlist.url) === currentCacheKey
  );

  if (!hasCachedInfo) {
    probingInfo = true;
    els.videoTitle.textContent = "Probing current tab with yt-dlp…";
    if (!probing.info) {
      send("probe", { url: currentUrl });
    }
  }

  if (!hasCachedPlaylist && !isPlaylistRunningHere) {
    if (probing.playlist) {
      probingPlaylist = true;
      els.playlistNone.classList.remove("hidden");
      els.playlistNone.textContent = "Probing playlist…";
    } else if (isLikelyPlaylistUrl(currentUrl)) {
      probingPlaylist = true;
      els.playlistNone.classList.remove("hidden");
      els.playlistNone.textContent = "Probing playlist…";
      send("probe_playlist", { url: currentUrl });
    }
  }

  updateRefreshButton();
}

boot();
