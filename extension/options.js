/**
 * options.js
 * ---------------------------------------------------------------------
 * Drives the redesigned two-column RetroTube Settings Console
 * (options.html). Reads/writes `retrotubeSettings` and keeps
 * `retrotubeTheme` synced bidirectionally in chrome.storage.local with
 * instant save & live updates across tabs.
 * ---------------------------------------------------------------------
 */

const { DEFAULT_SETTINGS, normalizeSettings, normalizeDomain } = globalThis.RetroTubeSettings;

const $ = (sel) => document.querySelector(sel);

const els = {
  saveStatus: $("#saveStatus"),
  quickThemeToggle: $("#quickThemeToggle"),
  sideLinks: Array.from(document.querySelectorAll(".side-link")),
  sections: Array.from(document.querySelectorAll(".settings-section")),

  overlayEnabled: $("#overlayEnabled"),
  detectorSubOptions: $("#detectorSubOptions"),
  headlessAudioDock: $("#headlessAudioDock"),
  iconPositionGroup: $("#iconPositionGroup"),
  visibilityModeGroup: $("#visibilityModeGroup"),

  domainInput: $("#domainInput"),
  addDomainBtn: $("#addDomainBtn"),
  domainFeedback: $("#domainFeedback"),
  domainList: $("#domainList"),
  domainEmpty: $("#domainEmpty"),

  sendCookies: $("#sendCookies"),

  defaultVideoFormatGroup: $("#defaultVideoFormatGroup"),
  defaultVideoQuality: $("#defaultVideoQuality"),
  defaultAudioFormatGroup: $("#defaultAudioFormatGroup"),
  defaultAudioQuality: $("#defaultAudioQuality"),
  defaultSubFormatGroup: $("#defaultSubFormatGroup"),
  concurrentFragments: $("#concurrentFragments"),
  fragDec: $("#fragDec"),
  fragInc: $("#fragInc"),
  downloadDir: $("#downloadDir"),

  themeCards: Array.from(document.querySelectorAll(".theme-card")),

  resetBtn: $("#resetBtn"),
};

let currentSettings = normalizeSettings(DEFAULT_SETTINGS);
let saveBadgeTimer = null;
let dirDebounceTimer = null;
let isSavingLocally = false;

const systemDarkQuery = window.matchMedia("(prefers-color-scheme: dark)");

/* ------------------------------------------------------------------ */
/* Status pill                                                         */
/* ------------------------------------------------------------------ */
function flashSaved(label = "Saved") {
  els.saveStatus.textContent = label;
  els.saveStatus.classList.add("visible");
  if (saveBadgeTimer) clearTimeout(saveBadgeTimer);
  saveBadgeTimer = setTimeout(() => {
    els.saveStatus.classList.remove("visible");
  }, 1800);
}

/* ------------------------------------------------------------------ */
/* Segmented control helpers                                           */
/* ------------------------------------------------------------------ */
function setGroupValue(container, value) {
  if (!container) return;
  container.querySelectorAll("button[data-value]").forEach((btn) => {
    const active = btn.dataset.value === String(value);
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  });
}

function bindSegmented(container, key) {
  if (!container) return;
  container.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-value]");
    if (!btn || btn.disabled) return;
    const val = btn.dataset.value;
    if (currentSettings[key] !== val) {
      updateSettings({ [key]: val });
    }
  });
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

  els.themeCards.forEach((card) => {
    const active = card.dataset.themeValue === themeValue;
    card.classList.toggle("active", active);
    card.setAttribute("aria-checked", String(active));
  });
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
  setGroupValue(els.iconPositionGroup, settings.iconPosition);
  setGroupValue(els.visibilityModeGroup, settings.visibilityMode);

  renderExcludedDomains(settings.excludedDomains);

  setSwitch(els.sendCookies, settings.sendCookies);

  setGroupValue(els.defaultVideoFormatGroup, settings.defaultVideoFormat);
  els.defaultVideoQuality.value = settings.defaultVideoQuality;
  setGroupValue(els.defaultAudioFormatGroup, settings.defaultAudioFormat);
  els.defaultAudioQuality.value = settings.defaultAudioQuality;
  setGroupValue(els.defaultSubFormatGroup, settings.defaultSubFormat);

  if (!skipFocusedInputs || document.activeElement !== els.concurrentFragments) {
    els.concurrentFragments.value = String(settings.concurrentFragments);
  }
  if (!skipFocusedInputs || document.activeElement !== els.downloadDir) {
    els.downloadDir.value = settings.downloadDir;
  }

  applyTheme(settings.theme);
}

/* ------------------------------------------------------------------ */
/* Persistence                                                         */
/* ------------------------------------------------------------------ */
async function persistSettings(nextSettings, label = "Saved") {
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
    setTimeout(() => {
      isSavingLocally = false;
    }, 50);
  }
}

async function updateSettings(patch, label = "Saved") {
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
/* Sidebar Scroll-Spy                                                  */
/* ------------------------------------------------------------------ */
function setActiveSideLink(sectionId) {
  els.sideLinks.forEach((link) => {
    link.classList.toggle("active", link.dataset.section === sectionId);
  });
}

els.sideLinks.forEach((link) => {
  link.addEventListener("click", () => {
    setActiveSideLink(link.dataset.section);
  });
});

if (typeof IntersectionObserver === "function" && els.sections.length > 0) {
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          setActiveSideLink(entry.target.id);
          break;
        }
      }
    },
    { rootMargin: "-15% 0px -65% 0px", threshold: 0.05 }
  );
  els.sections.forEach((sec) => observer.observe(sec));
}

/* ------------------------------------------------------------------ */
/* Event bindings                                                      */
/* ------------------------------------------------------------------ */
function bindSwitch(btn, key) {
  btn.addEventListener("click", () => {
    updateSettings({ [key]: !isSwitchChecked(btn) });
  });
}

bindSwitch(els.overlayEnabled, "overlayEnabled");
bindSwitch(els.headlessAudioDock, "headlessAudioDock");
bindSwitch(els.sendCookies, "sendCookies");

bindSegmented(els.iconPositionGroup, "iconPosition");
bindSegmented(els.visibilityModeGroup, "visibilityMode");
bindSegmented(els.defaultVideoFormatGroup, "defaultVideoFormat");
bindSegmented(els.defaultAudioFormatGroup, "defaultAudioFormat");
bindSegmented(els.defaultSubFormatGroup, "defaultSubFormat");

els.defaultVideoQuality.addEventListener("change", () => {
  updateSettings({ defaultVideoQuality: els.defaultVideoQuality.value });
});

els.defaultAudioQuality.addEventListener("change", () => {
  updateSettings({ defaultAudioQuality: els.defaultAudioQuality.value });
});

function commitFragments(overrideVal) {
  const raw = overrideVal !== undefined ? overrideVal : parseInt(els.concurrentFragments.value, 10);
  const clamped = Number.isFinite(raw)
    ? Math.max(1, Math.min(32, Math.round(raw)))
    : DEFAULT_SETTINGS.concurrentFragments;
  els.concurrentFragments.value = String(clamped);
  if (clamped !== currentSettings.concurrentFragments) {
    updateSettings({ concurrentFragments: clamped });
  }
}

els.concurrentFragments.addEventListener("change", () => commitFragments());
els.concurrentFragments.addEventListener("blur", () => commitFragments());
els.fragDec.addEventListener("click", () => commitFragments(currentSettings.concurrentFragments - 1));
els.fragInc.addEventListener("click", () => commitFragments(currentSettings.concurrentFragments + 1));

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

els.themeCards.forEach((card) => {
  card.addEventListener("click", () => {
    const val = card.dataset.themeValue;
    if (val && val !== currentSettings.theme) {
      updateSettings({ theme: val });
    }
  });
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
  persistSettings(defaults, "Reset");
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
