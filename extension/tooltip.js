/**
 * tooltip.js
 * ---------------------------------------------------------------------
 * Lightweight, zero-dependency Neo-Retro floating tooltip controller
 * shared by options.html and popup.html.
 *
 * Supports hover, keyboard focus, click-to-pin, Escape, and outside
 * click dismissal, with viewport-clamped positioning so tooltips never
 * clip inside the 400px popup or narrow Settings viewports.
 * ---------------------------------------------------------------------
 */

(function initRetroTooltips() {
  "use strict";

  const VIEWPORT_MARGIN = 10;
  const ANCHOR_GAP = 8;

  let popover = null;
  let titleEl = null;
  let bodyEl = null;
  let activeTrigger = null;
  let pinned = false;
  let hideTimer = null;

  function ensurePopover() {
    if (popover) return popover;
    popover = document.createElement("div");
    popover.className = "rt-tooltip-pop";
    popover.id = "rtTooltipPop";
    popover.setAttribute("role", "tooltip");
    popover.setAttribute("aria-hidden", "true");

    titleEl = document.createElement("div");
    titleEl.className = "rt-tooltip-title";
    bodyEl = document.createElement("div");
    bodyEl.className = "rt-tooltip-body";

    popover.appendChild(titleEl);
    popover.appendChild(bodyEl);
    document.body.appendChild(popover);

    popover.addEventListener("mouseenter", () => {
      if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = null;
      }
    });
    popover.addEventListener("mouseleave", () => {
      if (!pinned) scheduleHide();
    });
    return popover;
  }

  function positionPopover(trigger) {
    if (!popover || !trigger) return;
    const rect = trigger.getBoundingClientRect();
    const popRect = popover.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    // Prefer above the trigger if space allows; flip below otherwise.
    let top = rect.top - popRect.height - ANCHOR_GAP;
    if (top < VIEWPORT_MARGIN) {
      top = rect.bottom + ANCHOR_GAP;
    }
    if (top + popRect.height > vh - VIEWPORT_MARGIN) {
      top = Math.max(VIEWPORT_MARGIN, vh - popRect.height - VIEWPORT_MARGIN);
    }

    // Center horizontally on trigger, then clamp inside viewport bounds.
    let left = rect.left + rect.width / 2 - popRect.width / 2;
    left = Math.max(VIEWPORT_MARGIN, Math.min(left, vw - popRect.width - VIEWPORT_MARGIN));

    popover.style.top = `${Math.round(top)}px`;
    popover.style.left = `${Math.round(left)}px`;
  }

  function show(trigger, { pin = false } = {}) {
    const text = trigger.getAttribute("data-tooltip");
    if (!text) return;

    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }

    const pop = ensurePopover();
    if (activeTrigger && activeTrigger !== trigger) {
      activeTrigger.classList.remove("is-open");
      activeTrigger.removeAttribute("aria-describedby");
    }

    activeTrigger = trigger;
    pinned = pin;

    const title = trigger.getAttribute("data-tooltip-title") || "";
    titleEl.textContent = title;
    titleEl.classList.toggle("hidden", !title);
    bodyEl.textContent = text;

    trigger.classList.add("is-open");
    trigger.setAttribute("aria-describedby", pop.id);

    pop.setAttribute("aria-hidden", "false");
    pop.classList.add("visible");
    positionPopover(trigger);
  }

  function hide() {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    pinned = false;
    if (activeTrigger) {
      activeTrigger.classList.remove("is-open");
      activeTrigger.removeAttribute("aria-describedby");
      activeTrigger = null;
    }
    if (popover) {
      popover.classList.remove("visible");
      popover.setAttribute("aria-hidden", "true");
    }
  }

  function scheduleHide() {
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (!pinned) hide();
    }, 110);
  }

  function bindAll() {
    const triggers = document.querySelectorAll(".rt-info-btn[data-tooltip]");
    triggers.forEach((btn) => {
      if (btn.dataset.rtTooltipBound === "1") return;
      btn.dataset.rtTooltipBound = "1";

      btn.addEventListener("mouseenter", () => {
        if (!pinned || activeTrigger === btn) {
          show(btn, { pin: pinned && activeTrigger === btn });
        }
      });

      btn.addEventListener("mouseleave", () => {
        if (!pinned) scheduleHide();
      });

      btn.addEventListener("focus", () => {
        show(btn, { pin: false });
      });

      btn.addEventListener("blur", () => {
        if (!pinned) scheduleHide();
      });

      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (activeTrigger === btn && pinned) {
          hide();
        } else {
          show(btn, { pin: true });
        }
      });
    });
  }

  document.addEventListener("click", (e) => {
    if (!activeTrigger) return;
    if (activeTrigger.contains(e.target)) return;
    if (popover && popover.contains(e.target)) return;
    hide();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && activeTrigger) {
      hide();
    }
  });

  window.addEventListener(
    "scroll",
    () => {
      if (activeTrigger) positionPopover(activeTrigger);
    },
    true
  );

  window.addEventListener("resize", () => {
    if (activeTrigger) positionPopover(activeTrigger);
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindAll);
  } else {
    bindAll();
  }
})();
