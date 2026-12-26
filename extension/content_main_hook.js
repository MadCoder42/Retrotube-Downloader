/**
 * content_main_hook.js
 * ---------------------------------------------------------------------
 * Runs in the page's MAIN world at document_start.
 *
 * Detects detached HTMLMediaElement instances (e.g. `new Audio(url)` or
 * `document.createElement("audio")` never appended to the DOM) when
 * `.play()` is invoked, and relays lightweight metadata to content.js
 * via window.postMessage. Zero overhead on connected DOM media nodes.
 * ---------------------------------------------------------------------
 */
(function () {
  "use strict";

  if (window.__retrotubeMainHookInstalled) return;
  window.__retrotubeMainHookInstalled = true;

  const proto = typeof HTMLMediaElement !== "undefined" && HTMLMediaElement.prototype;
  if (!proto || typeof proto.play !== "function") return;

  const origPlay = proto.play;
  const instanceIds = new WeakMap();
  const hookedInstances = new WeakSet();
  let nextId = 1;

  function getInstanceId(el) {
    let id = instanceIds.get(el);
    if (!id) {
      id = "detached_" + nextId++;
      instanceIds.set(el, id);
    }
    return id;
  }

  function postDetachedEvent(el, eventName) {
    try {
      const src = el.currentSrc || el.src || "";
      const duration =
        typeof el.duration === "number" && Number.isFinite(el.duration)
          ? el.duration
          : null;
      window.postMessage(
        {
          __retrotube: true,
          type: "detached_media",
          event: eventName,
          id: getInstanceId(el),
          tagName: String(el.tagName || "AUDIO").toLowerCase(),
          src,
          duration,
        },
        "*"
      );
    } catch (_) {
      // Ignore postMessage failures in restricted contexts.
    }
  }

  function hookInstanceOnce(el) {
    if (hookedInstances.has(el)) return;
    hookedInstances.add(el);

    el.addEventListener("playing", function () {
      if (!el.isConnected) postDetachedEvent(el, "play");
    });
    el.addEventListener("loadedmetadata", function () {
      if (!el.isConnected && !el.paused && !el.ended) {
        postDetachedEvent(el, "play");
      }
    });
    el.addEventListener("pause", function () {
      postDetachedEvent(el, "pause");
    });
    el.addEventListener("ended", function () {
      postDetachedEvent(el, "ended");
    });
  }

  proto.play = function play() {
    if (this && !this.isConnected) {
      hookInstanceOnce(this);
      postDetachedEvent(this, "play");
    }
    return origPlay.apply(this, arguments);
  };
})();
