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
  cookiePermNotice: $("#cookiePermNotice"),
  grantCookiePermBtn: $("#grantCookiePermBtn"),
  disableCookieBtn: $("#disableCookieBtn"),
  cookiePermFeedback: $("#cookiePermFeedback"),
  cookieDomainInput: $("#cookieDomainInput"),
  addCookieDomainBtn: $("#addCookieDomainBtn"),
  cookieDomainFeedback: $("#cookieDomainFeedback"),
  cookieDomainList: $("#cookieDomainList"),
  cookieDomainEmpty: $("#cookieDomainEmpty"),
  allowLanUrls: $("#allowLanUrls"),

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
let hasCookiePermission = false;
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
/* Optional cookies permission helpers                                 */
/* ------------------------------------------------------------------ */
function setCookiePermFeedback(msg) {
  if (!msg) {
    els.cookiePermFeedback.textContent = "";
    els.cookiePermFeedback.classList.add("hidden");
  } else {
    els.cookiePermFeedback.textContent = msg;
    els.cookiePermFeedback.classList.remove("hidden");
  }
}

function syncCookiePermissionNotice(settings = currentSettings) {
  const needsGrant = Boolean(settings.sendCookies) && !hasCookiePermission;
  els.cookiePermNotice.classList.toggle("hidden", !needsGrant);
}

async function checkCookiePermission() {
  if (!chrome.permissions || typeof chrome.permissions.contains !== "function") {
    hasCookiePermission = false;
    syncCookiePermissionNotice();
    return false;
  }
  try {
    hasCookiePermission = Boolean(
      await chrome.permissions.contains({ permissions: ["cookies"] })
    );
  } catch (_err) {
    hasCookiePermission = false;
  }
  syncCookiePermissionNotice();
  return hasCookiePermission;
}

async function requestCookiePermission() {
  if (!chrome.permissions || typeof chrome.permissions.request !== "function") {
    return false;
  }
  try {
    const granted = Boolean(
      await chrome.permissions.request({ permissions: ["cookies"] })
    );
    hasCookiePermission = granted;
    syncCookiePermissionNotice();
    return granted;
  } catch (_err) {
    hasCookiePermission = false;
    syncCookiePermissionNotice();
    return false;
  }
}

async function revokeCookiePermission() {
  if (!chrome.permissions || typeof chrome.permissions.remove !== "function") {
    return;
  }
  try {
    await chrome.permissions.remove({ permissions: ["cookies"] });
  } catch (_err) {
    // Ignore if already removed or browser disallows removal.
  }
  await checkCookiePermission();
}

/* ------------------------------------------------------------------ */
/* Render settings to DOM                                              */
/* ------------------------------------------------------------------ */
function renderDomainChipList(listEl, emptyEl, domains, onRemove) {
  listEl.innerHTML = "";
  const list = Array.isArray(domains) ? domains : [];
  emptyEl.classList.toggle("hidden", list.length > 0);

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
    removeBtn.addEventListener("click", () => onRemove(domain));

    chip.appendChild(text);
    chip.appendChild(removeBtn);
    listEl.appendChild(chip);
  }
}

function renderExcludedDomains(domains) {
  renderDomainChipList(els.domainList, els.domainEmpty, domains, (domain) => {
    const next = currentSettings.excludedDomains.filter((d) => d !== domain);
    updateSettings({ excludedDomains: next });
  });
}

function renderCookieAllowedDomains(domains) {
  renderDomainChipList(
    els.cookieDomainList,
    els.cookieDomainEmpty,
    domains,
    (domain) => {
      const current = Array.isArray(currentSettings.cookieAllowedDomains)
        ? currentSettings.cookieAllowedDomains
        : [];
      const next = current.filter((d) => d !== domain);
      updateSettings({ cookieAllowedDomains: next });
    }
  );
}

function renderAll(settings, { skipFocusedInputs = false } = {}) {
  setSwitch(els.overlayEnabled, settings.overlayEnabled);
  els.detectorSubOptions.classList.toggle("dimmed", !settings.overlayEnabled);
  setSwitch(els.headlessAudioDock, settings.headlessAudioDock);
  setGroupValue(els.iconPositionGroup, settings.iconPosition);
  setGroupValue(els.visibilityModeGroup, settings.visibilityMode);

  renderExcludedDomains(settings.excludedDomains);

  setSwitch(els.sendCookies, settings.sendCookies);
  syncCookiePermissionNotice(settings);
  renderCookieAllowedDomains(settings.cookieAllowedDomains);
  setSwitch(els.allowLanUrls, Boolean(settings.allowLanUrls));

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
/* Cookie allowed domains input                                        */
/* ------------------------------------------------------------------ */
function setCookieDomainError(msg) {
  if (!msg) {
    els.cookieDomainFeedback.textContent = "";
    els.cookieDomainFeedback.classList.add("hidden");
  } else {
    els.cookieDomainFeedback.textContent = msg;
    els.cookieDomainFeedback.classList.remove("hidden");
  }
}

function handleAddCookieDomain() {
  const raw = els.cookieDomainInput.value.trim();
  if (!raw) {
    setCookieDomainError("Enter a domain name or URL (e.g. example.com).");
    return;
  }
  const normalized = normalizeDomain(raw);
  if (!normalized || (!normalized.includes(".") && normalized !== "localhost")) {
    setCookieDomainError("Could not parse a valid domain name.");
    return;
  }
  const existing = Array.isArray(currentSettings.cookieAllowedDomains)
    ? currentSettings.cookieAllowedDomains
    : [];
  if (existing.includes(normalized)) {
    setCookieDomainError(`"${normalized}" is already in the cookie allowlist.`);
    els.cookieDomainInput.select();
    return;
  }
  setCookieDomainError("");
  els.cookieDomainInput.value = "";
  updateSettings({ cookieAllowedDomains: [...existing, normalized] });
}

els.addCookieDomainBtn.addEventListener("click", handleAddCookieDomain);
els.cookieDomainInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    handleAddCookieDomain();
  } else {
    setCookieDomainError("");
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
bindSwitch(els.allowLanUrls, "allowLanUrls");

els.sendCookies.addEventListener("click", async () => {
  const wantEnabled = !isSwitchChecked(els.sendCookies);
  setCookiePermFeedback("");

  if (wantEnabled) {
    const granted = await requestCookiePermission();
    if (!granted) {
      setSwitch(els.sendCookies, false);
      if (currentSettings.sendCookies) {
        await updateSettings({ sendCookies: false });
      }
      setCookiePermFeedback(
        "Cookie permission was denied. RetroTube will not read or forward browser cookies."
      );
      return;
    }
    await updateSettings({ sendCookies: true });
  } else {
    await updateSettings({ sendCookies: false });
    await revokeCookiePermission();
  }
});

els.grantCookiePermBtn.addEventListener("click", async () => {
  setCookiePermFeedback("");
  const granted = await requestCookiePermission();
  if (granted) {
    flashSaved("Permission granted");
  } else {
    setCookiePermFeedback(
      "Cookie permission was not granted. Grant permission or turn off cookie forwarding."
    );
  }
});

els.disableCookieBtn.addEventListener("click", async () => {
  setCookiePermFeedback("");
  await updateSettings({ sendCookies: false });
  await revokeCookiePermission();
});

if (chrome.permissions && chrome.permissions.onAdded) {
  chrome.permissions.onAdded.addListener(() => {
    checkCookiePermission();
  });
}
if (chrome.permissions && chrome.permissions.onRemoved) {
  chrome.permissions.onRemoved.addListener(() => {
    checkCookiePermission();
  });
}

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

els.resetBtn.addEventListener("click", async () => {
  setDomainError("");
  setCookieDomainError("");
  setCookiePermFeedback("");
  els.domainInput.value = "";
  els.cookieDomainInput.value = "";
  const defaults = normalizeSettings(DEFAULT_SETTINGS);
  renderAll(defaults);
  await persistSettings(defaults, "Reset");
  if (hasCookiePermission) {
    await revokeCookiePermission();
  }
});

/* ------------------------------------------------------------------ */
/* Live sync from other tabs / popup / content script                  */
/* ------------------------------------------------------------------ */
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local" || isSavingLocally) return;

  if (changes.retrotubeSettings) {
    currentSettings = normalizeSettings(changes.retrotubeSettings.newValue);
    renderAll(currentSettings, { skipFocusedInputs: true });
    checkCookiePermission();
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
  await checkCookiePermission();
  renderAll(currentSettings);
}

boot();
