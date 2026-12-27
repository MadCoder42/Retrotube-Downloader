/**
 * content_main_hook.js
 * ---------------------------------------------------------------------
 * Runs in the page's MAIN world at document_start.
 *
 * Detects detached HTMLMediaElement instances (e.g. `new Audio(url)` or
 * `document.createElement("audio")` never appended to the DOM) when
 * `.play()` is invoked, and relays lightweight metadata to content.js
 * via origin-scoped postMessage (or a scoped CustomEvent on opaque
 * "null" origins). Zero global window fingerprint and zero overhead on
 * connected DOM media nodes.
 * ---------------------------------------------------------------------
 */
(function () {
  "use strict";

  const proto = typeof HTMLMediaElement !== "undefined" && HTMLMediaElement.prototype;
  if (!proto || typeof proto.play !== "function") return;

  // Guard against double-install via a non-enumerable Symbol on
  // HTMLMediaElement.prototype without exposing any property on window.
  const HOOK_SYM = Symbol.for("media.play.observer.v1");
  if (proto[HOOK_SYM]) return;
  try {
    Object.defineProperty(proto, HOOK_SYM, {
      value: true,
      enumerable: false,
      configurable: false,
      writable: false,
    });
  } catch (_) {
    return;
  }

  // Capture pristine browser primitives at document_start before page scripts run.
  const origPlay = proto.play;
  const origPostMessage =
    typeof window.postMessage === "function"
      ? window.postMessage.bind(window)
      : null;
  const OrigCustomEvent = typeof CustomEvent === "function" ? CustomEvent : null;
  const origDispatchEvent =
    typeof EventTarget !== "undefined" &&
    EventTarget.prototype &&
    typeof EventTarget.prototype.dispatchEvent === "function"
      ? EventTarget.prototype.dispatchEvent
      : null;
  const origAddEventListener =
    typeof EventTarget !== "undefined" &&
    EventTarget.prototype &&
    typeof EventTarget.prototype.addEventListener === "function"
      ? EventTarget.prototype.addEventListener
      : null;
  const origDateNow = Date.now;

  const DETACHED_EVENT_NAME = "retrotube:detached_media";
  const RATE_LIMIT_MS = 100;

  const instanceIds = new WeakMap();
  const hookedInstances = new WeakSet();
  const lastPostedAt = new WeakMap();
  let nextId = 1;

  function getInstanceId(el) {
    let id = instanceIds.get(el);
    if (!id) {
      id = "detached_" + nextId++;
      instanceIds.set(el, id);
    }
    return id;
  }

  function sanitizeHttpSrc(raw) {
    if (typeof raw !== "string") return "";
    const trimmed = raw.trim();
    if (!trimmed || /^(blob:|data:|javascript:|mediasource:)/i.test(trimmed)) {
      return "";
    }
    try {
      const u = new URL(trimmed, location.href);
      return u.protocol === "http:" || u.protocol === "https:" ? u.href : "";
    } catch (_) {
      return "";
    }
  }

  function postDetachedEvent(el, eventName) {
    try {
      const now = origDateNow();
      const prev = lastPostedAt.get(el);
      if (prev && now - prev < RATE_LIMIT_MS) return;
      lastPostedAt.set(el, now);

      const src = sanitizeHttpSrc(el.currentSrc || el.src || "");
      const duration =
        typeof el.duration === "number" &&
        Number.isFinite(el.duration) &&
        el.duration >= 0
          ? el.duration
          : null;
      const rawTag = String(el.tagName || "AUDIO").toLowerCase();
      const tagName = rawTag === "video" ? "video" : "audio";

      const payload = {
        __retrotube: true,
        type: "detached_media",
        event: eventName,
        id: getInstanceId(el),
        tagName,
        src,
        duration,
      };

      const origin = typeof location !== "undefined" ? location.origin : "";
      if (origin && origin !== "null") {
        if (origPostMessage) {
          origPostMessage(payload, origin);
        }
      } else if (
        OrigCustomEvent &&
        origDispatchEvent &&
        typeof document !== "undefined"
      ) {
        origDispatchEvent.call(
          document,
          new OrigCustomEvent(DETACHED_EVENT_NAME, { detail: payload })
        );
      }
    } catch (_) {
      // Ignore postMessage / dispatch failures in restricted contexts.
    }
  }

  function hookInstanceOnce(el) {
    if (hookedInstances.has(el) || !origAddEventListener) return;
    hookedInstances.add(el);

    origAddEventListener.call(el, "playing", function () {
      if (!el.isConnected) postDetachedEvent(el, "play");
    });
    origAddEventListener.call(el, "loadedmetadata", function () {
      if (!el.isConnected && !el.paused && !el.ended) {
        postDetachedEvent(el, "play");
      }
    });
    origAddEventListener.call(el, "pause", function () {
      postDetachedEvent(el, "pause");
    });
    origAddEventListener.call(el, "ended", function () {
      postDetachedEvent(el, "ended");
    });
  }

  proto.play = function play() {
    if (
      this &&
      typeof this === "object" &&
      !this.isConnected &&
      typeof this.addEventListener === "function"
    ) {
      hookInstanceOnce(this);
      postDetachedEvent(this, "play");
    }
    return origPlay.apply(this, arguments);
  };
})();
