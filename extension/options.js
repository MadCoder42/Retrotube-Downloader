/**
 * options.js
 * ---------------------------------------------------------------------
 * Drives the RetroTube Downloader Settings page (options.html).
 * Reads/writes `retrotubeSettings` and keeps `retrotubeTheme` synced
 * bidirectionally in chrome.storage.local with instant save & live
 * updates across tabs.
 * ---------------------------------------------------------------------
 */

const { DEFAULT_SETTINGS, normalizeSettings, normalizeDomain } = globalThis.RetroTubeSettings;

const $ = (sel) => document.querySelector(sel);

const els = {
  saveStatus: $("#saveStatus"),
  quickThemeToggle: $("#quickThemeToggle"),

  overlayEnabled: $("#overlayEnabled"),
  detectorSubOptions: $("#detectorSubOptions"),
  headlessAudioDock: $("#headlessAudioDock"),
  iconPosition: $("#iconPosition"),
  visibilityMode: $("#visibilityMode"),

  domainInput: $("#domainInput"),
  addDomainBtn: $("#addDomainBtn"),
  domainFeedback: $("#domainFeedback"),
  domainList: $("#domainList"),
  domainEmpty: $("#domainEmpty"),

  sendCookies: $("#sendCookies"),

  defaultVideoFormat: $("#defaultVideoFormat"),
  defaultVideoQuality: $("#defaultVideoQuality"),
  defaultAudioFormat: $("#defaultAudioFormat"),
  defaultAudioQuality: $("#defaultAudioQuality"),
  defaultSubFormat: $("#defaultSubFormat"),
  concurrentFragments: $("#concurrentFragments"),
  downloadDir: $("#downloadDir"),

  themeSelect: $("#themeSelect"),

  resetBtn: $("#resetBtn"),
};

let currentSettings = normalizeSettings(DEFAULT_SETTINGS);
let saveBadgeTimer = null;
let dirDebounceTimer = null;
let isSavingLocally = false;

const systemDarkQuery = window.matchMedia("(prefers-color-scheme: dark)");

/* ------------------------------------------------------------------ */
/* Status badge                                                        */
/* ------------------------------------------------------------------ */
function flashSaved(label = "SAVED \u2714") {
  els.saveStatus.textContent = label;
  els.saveStatus.classList.add("visible");
  if (saveBadgeTimer) clearTimeout(saveBadgeTimer);
  saveBadgeTimer = setTimeout(() => {
    els.saveStatus.classList.remove("visible");
  }, 1800);
}

/* ------------------------------------------------------------------ */
/* Theme helpers                                                       */
/* ------------------------------------------------------------------ */
function resolveIsLight(themeValue) {
  if (themeValue === "light") return true;
  if (themeValue === "dark") return false;
  return !systemDarkQuery.matches;
}

function applyTheme(themeValue) {
  const isLight = resolveIsLight(themeValue);
  document.body.classList.toggle("light-theme", isLight);
  els.quickThemeToggle.setAttribute("aria-pressed", String(isLight));
}

systemDarkQuery.addEventListener("change", () => {
  if (currentSettings.theme === "system") {
    applyTheme("system");
  }
});

/* ------------------------------------------------------------------ */
/* Switch helpers                                                      */
/* ------------------------------------------------------------------ */
function setSwitch(btn, checked) {
  btn.setAttribute("aria-checked", String(!!checked));
}

function isSwitchChecked(btn) {
  return btn.getAttribute("aria-checked") === "true";
}

/* ------------------------------------------------------------------ */
/* Render settings to DOM                                              */
/* ------------------------------------------------------------------ */
function renderExcludedDomains(domains) {
  els.domainList.innerHTML = "";
  const list = Array.isArray(domains) ? domains : [];
  els.domainEmpty.classList.toggle("hidden", list.length > 0);

  for (const domain of list) {
    const chip = document.createElement("span");
    chip.className = "domain-chip";

    const text = document.createElement("span");
    text.textContent = domain;

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "chip-remove";
    removeBtn.textContent = "\u00d7";
    removeBtn.title = `Remove ${domain}`;
    removeBtn.setAttribute("aria-label", `Remove ${domain}`);
    removeBtn.addEventListener("click", () => {
      const next = currentSettings.excludedDomains.filter((d) => d !== domain);
      updateSettings({ excludedDomains: next });
    });

    chip.appendChild(text);
    chip.appendChild(removeBtn);
    els.domainList.appendChild(chip);
  }
}

function renderAll(settings, { skipFocusedInputs = false } = {}) {
  setSwitch(els.overlayEnabled, settings.overlayEnabled);
  els.detectorSubOptions.classList.toggle("dimmed", !settings.overlayEnabled);
  setSwitch(els.headlessAudioDock, settings.headlessAudioDock);
  els.iconPosition.value = settings.iconPosition;
  els.visibilityMode.value = settings.visibilityMode;

  renderExcludedDomains(settings.excludedDomains);

  setSwitch(els.sendCookies, settings.sendCookies);

  els.defaultVideoFormat.value = settings.defaultVideoFormat;
  els.defaultVideoQuality.value = settings.defaultVideoQuality;
  els.defaultAudioFormat.value = settings.defaultAudioFormat;
  els.defaultAudioQuality.value = settings.defaultAudioQuality;
  els.defaultSubFormat.value = settings.defaultSubFormat;

  if (!skipFocusedInputs || document.activeElement !== els.concurrentFragments) {
    els.concurrentFragments.value = String(settings.concurrentFragments);
  }
  if (!skipFocusedInputs || document.activeElement !== els.downloadDir) {
    els.downloadDir.value = settings.downloadDir;
  }

  els.themeSelect.value = settings.theme;
  applyTheme(settings.theme);
}

/* ------------------------------------------------------------------ */
/* Persistence                                                         */
/* ------------------------------------------------------------------ */
async function persistSettings(nextSettings, label = "SAVED \u2714") {
  currentSettings = normalizeSettings(nextSettings);
  isSavingLocally = true;
  try {
    await chrome.storage.local.set({ retrotubeSettings: currentSettings });
    if (currentSettings.theme === "dark" || currentSettings.theme === "light") {
      await chrome.storage.local.set({ retrotubeTheme: currentSettings.theme });
    } else {
      await chrome.storage.local.remove("retrotubeTheme");
    }
    flashSaved(label);
  } finally {
    // Allow microtask queue to drain so our own onChanged handler ignores echo
    setTimeout(() => {
      isSavingLocally = false;
    }, 50);
  }
}

async function updateSettings(patch, label = "SAVED \u2714") {
  const next = normalizeSettings({ ...currentSettings, ...patch });
  renderAll(next, { skipFocusedInputs: true });
  await persistSettings(next, label);
}

/* ------------------------------------------------------------------ */
/* Domain blocklist input                                              */
/* ------------------------------------------------------------------ */
function setDomainError(msg) {
  if (!msg) {
    els.domainFeedback.textContent = "";
    els.domainFeedback.classList.add("hidden");
  } else {
    els.domainFeedback.textContent = msg;
    els.domainFeedback.classList.remove("hidden");
  }
}

function handleAddDomain() {
  const raw = els.domainInput.value.trim();
  if (!raw) {
    setDomainError("Enter a domain name or URL (e.g. example.com).");
    return;
  }
  const normalized = normalizeDomain(raw);
  if (!normalized || (!normalized.includes(".") && normalized !== "localhost")) {
    setDomainError("Could not parse a valid domain name.");
    return;
  }
  if (currentSettings.excludedDomains.includes(normalized)) {
    setDomainError(`"${normalized}" is already in the blocklist.`);
    els.domainInput.select();
    return;
  }
  setDomainError("");
  els.domainInput.value = "";
  updateSettings({ excludedDomains: [...currentSettings.excludedDomains, normalized] });
}

els.addDomainBtn.addEventListener("click", handleAddDomain);
els.domainInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    handleAddDomain();
  } else {
    setDomainError("");
  }
});

/* ------------------------------------------------------------------ */
/* Event bindings                                                      */
/* ------------------------------------------------------------------ */
function bindSwitch(btn, key) {
  btn.addEventListener("click", () => {
    const nextVal = !isSwitchChecked(btn);
    updateSettings({ [key]: nextVal });
  });
}

bindSwitch(els.overlayEnabled, "overlayEnabled");
bindSwitch(els.headlessAudioDock, "headlessAudioDock");
bindSwitch(els.sendCookies, "sendCookies");

els.iconPosition.addEventListener("change", () => {
  updateSettings({ iconPosition: els.iconPosition.value });
});

els.visibilityMode.addEventListener("change", () => {
  updateSettings({ visibilityMode: els.visibilityMode.value });
});

els.defaultVideoFormat.addEventListener("change", () => {
  updateSettings({ defaultVideoFormat: els.defaultVideoFormat.value });
});

els.defaultVideoQuality.addEventListener("change", () => {
  updateSettings({ defaultVideoQuality: els.defaultVideoQuality.value });
});

els.defaultAudioFormat.addEventListener("change", () => {
  updateSettings({ defaultAudioFormat: els.defaultAudioFormat.value });
});

els.defaultAudioQuality.addEventListener("change", () => {
  updateSettings({ defaultAudioQuality: els.defaultAudioQuality.value });
});

els.defaultSubFormat.addEventListener("change", () => {
  updateSettings({ defaultSubFormat: els.defaultSubFormat.value });
});

function commitFragments() {
  const parsed = parseInt(els.concurrentFragments.value, 10);
  const clamped = Number.isFinite(parsed)
    ? Math.max(1, Math.min(32, parsed))
    : DEFAULT_SETTINGS.concurrentFragments;
  els.concurrentFragments.value = String(clamped);
  if (clamped !== currentSettings.concurrentFragments) {
    updateSettings({ concurrentFragments: clamped });
  }
}

els.concurrentFragments.addEventListener("change", commitFragments);
els.concurrentFragments.addEventListener("blur", commitFragments);

function commitDownloadDir() {
  if (dirDebounceTimer) {
    clearTimeout(dirDebounceTimer);
    dirDebounceTimer = null;
  }
  const val = els.downloadDir.value.trim();
  if (val !== currentSettings.downloadDir) {
    updateSettings({ downloadDir: val });
  }
}

els.downloadDir.addEventListener("input", () => {
  if (dirDebounceTimer) clearTimeout(dirDebounceTimer);
  dirDebounceTimer = setTimeout(commitDownloadDir, 400);
});
els.downloadDir.addEventListener("change", commitDownloadDir);
els.downloadDir.addEventListener("blur", commitDownloadDir);

els.themeSelect.addEventListener("change", () => {
  updateSettings({ theme: els.themeSelect.value });
});

els.quickThemeToggle.addEventListener("click", () => {
  const currentlyLight = document.body.classList.contains("light-theme");
  updateSettings({ theme: currentlyLight ? "dark" : "light" });
});

els.resetBtn.addEventListener("click", () => {
  setDomainError("");
  els.domainInput.value = "";
  const defaults = normalizeSettings(DEFAULT_SETTINGS);
  renderAll(defaults);
  persistSettings(defaults, "RESET \u2714");
});

/* ------------------------------------------------------------------ */
/* Live sync from other tabs / popup / content script                  */
/* ------------------------------------------------------------------ */
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local" || isSavingLocally) return;

  if (changes.retrotubeSettings) {
    currentSettings = normalizeSettings(changes.retrotubeSettings.newValue);
    renderAll(currentSettings, { skipFocusedInputs: true });
    return;
  }

  if (changes.retrotubeTheme) {
    const newTheme = changes.retrotubeTheme.newValue;
    const mapped = (newTheme === "dark" || newTheme === "light") ? newTheme : "system";
    if (mapped !== currentSettings.theme) {
      currentSettings = normalizeSettings({ ...currentSettings, theme: mapped });
      els.themeSelect.value = currentSettings.theme;
      applyTheme(currentSettings.theme);
    }
  }
});

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */
async function boot() {
  const stored = await chrome.storage.local.get(["retrotubeSettings", "retrotubeTheme"]);
  const hasStoredSettings = stored.retrotubeSettings && typeof stored.retrotubeSettings === "object";
  const merged = hasStoredSettings
    ? normalizeSettings(stored.retrotubeSettings)
    : normalizeSettings({
        ...DEFAULT_SETTINGS,
        theme:
          stored.retrotubeTheme === "dark" || stored.retrotubeTheme === "light"
            ? stored.retrotubeTheme
            : DEFAULT_SETTINGS.theme,
      });

  currentSettings = merged;
  renderAll(currentSettings);
}

boot();
