/**
 * help.js
 * ---------------------------------------------------------------------
 * Live theme sync and click-to-copy command helpers for help.html.
 * ---------------------------------------------------------------------
 */

const { DEFAULT_SETTINGS, normalizeSettings } = globalThis.RetroTubeSettings;

const themeToggle = document.getElementById("themeToggle");
const systemDarkQuery = window.matchMedia("(prefers-color-scheme: dark)");

let currentSettings = normalizeSettings(DEFAULT_SETTINGS);

function resolveIsLight(themeValue) {
  if (themeValue === "light") return true;
  if (themeValue === "dark") return false;
  return !systemDarkQuery.matches;
}

function applyTheme(themeValue) {
  const isLight = resolveIsLight(themeValue);
  document.body.classList.toggle("light-theme", isLight);
  if (themeToggle) themeToggle.setAttribute("aria-pressed", String(isLight));
}

systemDarkQuery.addEventListener("change", () => {
  if (currentSettings.theme === "system") applyTheme("system");
});

if (themeToggle) {
  themeToggle.addEventListener("click", async () => {
    const nextTheme = document.body.classList.contains("light-theme") ? "dark" : "light";
    currentSettings = normalizeSettings({ ...currentSettings, theme: nextTheme });
    applyTheme(nextTheme);
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
      await chrome.storage.local.set({
        retrotubeTheme: nextTheme,
        retrotubeSettings: currentSettings,
      });
    }
  });
}

document.querySelectorAll(".copy-btn[data-copy]").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const text = btn.dataset.copy || "";
    try {
      await navigator.clipboard.writeText(text);
    } catch (_err) {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    const prev = btn.textContent;
    btn.textContent = "Copied";
    btn.classList.add("copied");
    setTimeout(() => {
      btn.textContent = prev;
      btn.classList.remove("copied");
    }, 1500);
  });
});

if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;
    if (changes.retrotubeSettings) {
      currentSettings = normalizeSettings(changes.retrotubeSettings.newValue);
      applyTheme(currentSettings.theme);
    } else if (changes.retrotubeTheme) {
      const t = changes.retrotubeTheme.newValue;
      currentSettings = normalizeSettings({
        ...currentSettings,
        theme: t === "dark" || t === "light" ? t : "system",
      });
      applyTheme(currentSettings.theme);
    }
  });
}

async function boot() {
  if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
    const stored = await chrome.storage.local.get(["retrotubeSettings", "retrotubeTheme"]);
    const hasSettings = stored.retrotubeSettings && typeof stored.retrotubeSettings === "object";
    currentSettings = hasSettings
      ? normalizeSettings(stored.retrotubeSettings)
      : normalizeSettings({
          ...DEFAULT_SETTINGS,
          theme:
            stored.retrotubeTheme === "dark" || stored.retrotubeTheme === "light"
              ? stored.retrotubeTheme
              : DEFAULT_SETTINGS.theme,
        });
  }
  applyTheme(currentSettings.theme);
}

boot();
