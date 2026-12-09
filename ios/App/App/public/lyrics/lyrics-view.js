// @ts-check
(function (root) {
  "use strict";

  const MANUAL_SCROLL_PAUSE_MS = 3000;

  function escapeText(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  /**
   * Track per-container user scroll override (pauses auto-scroll for 3000ms without rendering any floating pill).
   * WeakMap avoids touching or polluting global app state.
   */
  const containerStates = typeof WeakMap !== "undefined" ? new WeakMap() : null;

  function getContainerCtrl(box) {
    if (!box || !containerStates) return null;
    let ctrl = containerStates.get(box);
    if (!ctrl) {
      ctrl = {
        pausedUntil: 0,
        resumeTimer: 0,
        programmaticUntil: 0,
        lastTouchY: 0,
        onResume: null,
        onPause: null,
      };
      containerStates.set(box, ctrl);
    }
    return ctrl;
  }

  function markProgrammaticScroll(box, durationMs = 420) {
    const ctrl = getContainerCtrl(box);
    if (ctrl) ctrl.programmaticUntil = Date.now() + durationMs;
  }

  function isAutoScrollPaused(box) {
    const ctrl = getContainerCtrl(box);
    if (!ctrl) return false;
    return ctrl.pausedUntil > Date.now();
  }

  function clearManualScrollPause(box, triggerResume = false) {
    const ctrl = getContainerCtrl(box);
    if (!ctrl) return;
    ctrl.pausedUntil = 0;
    if (ctrl.resumeTimer) {
      clearTimeout(ctrl.resumeTimer);
      ctrl.resumeTimer = 0;
    }
    if (triggerResume && typeof ctrl.onResume === "function") {
      ctrl.onResume();
    }
  }

  function pauseAutoScrollForUser(box, onAutoResume, onPause) {
    const ctrl = getContainerCtrl(box);
    if (!ctrl) return;
    if (typeof onAutoResume === "function") ctrl.onResume = onAutoResume;
    if (typeof onPause === "function") ctrl.onPause = onPause;
    ctrl.pausedUntil = Date.now() + MANUAL_SCROLL_PAUSE_MS;
    if (typeof ctrl.onPause === "function") ctrl.onPause();
    if (ctrl.resumeTimer) clearTimeout(ctrl.resumeTimer);
    ctrl.resumeTimer = setTimeout(() => {
      ctrl.resumeTimer = 0;
      if (Date.now() >= ctrl.pausedUntil) {
        ctrl.pausedUntil = 0;
        if (typeof ctrl.onResume === "function") ctrl.onResume();
      }
    }, MANUAL_SCROLL_PAUSE_MS + 30);
  }

  function bindLyricsScrollOverride(box, onResume, onPause) {
    if (!box) return;
    const ctrl = getContainerCtrl(box);
    if (ctrl) {
      if (typeof onResume === "function") ctrl.onResume = onResume;
      if (typeof onPause === "function") ctrl.onPause = onPause;
    }
    if (box._muchiScrollOverrideBound) return;
    box._muchiScrollOverrideBound = true;

    const triggerPause = () => {
      if (ctrl && Date.now() < ctrl.programmaticUntil) return;
      pauseAutoScrollForUser(box, ctrl && ctrl.onResume, ctrl && ctrl.onPause);
    };

    box.addEventListener("wheel", triggerPause, { passive: true });
    box.addEventListener("touchstart", (e) => {
      if (ctrl && e.touches && e.touches[0]) ctrl.lastTouchY = e.touches[0].clientY;
    }, { passive: true });
    box.addEventListener("touchmove", triggerPause, { passive: true });
    box.addEventListener("scroll", () => {
      if (ctrl && Date.now() >= ctrl.programmaticUntil) {
        triggerPause();
      }
    }, { passive: true });
  }

  /**
   * Build compact -50ms / +50ms calibrator + instrumental gap HTML snippets cleanly matching Muchi tokens.
   */
  function calibratorControlsHTML(offsetMs) {
    const Cache = root.MuchiLyricsCache;
    const label = Cache ? Cache.formatSyncOffsetLabel(offsetMs) : `${Math.round(Number(offsetMs) || 0)}ms`;
    return `<div class="ly-calibrator" role="group" aria-label="Lyric timing offset calibration">
      <button type="button" class="ly-cal-btn" data-ly-offset-step="-50" title="Show lyrics 50ms later (-50ms)" aria-label="Show lyrics 50ms later">-50ms</button>
      <button type="button" class="ly-cal-val" data-ly-offset-reset="1" title="Reset timing offset to 0ms" aria-label="Current timing offset ${escapeText(label)}">${escapeText(label)}</button>
      <button type="button" class="ly-cal-btn" data-ly-offset-step="50" title="Show lyrics 50ms earlier (+50ms)" aria-label="Show lyrics 50ms earlier">+50ms</button>
    </div>`;
  }

  function instrumentalGapBannerHTML(gap) {
    const active = Boolean(gap && gap.isInstrumentalGap);
    const kindLabel = gap && gap.kind === "intro" ? "Intro" : "Instrumental break";
    const secLeft = gap && gap.remainingMs > 0 ? Math.max(1, Math.ceil(gap.remainingMs / 1000)) : 0;
    return `<div class="ly-gap-indicator${active ? " is-active" : ""}" data-ly-gap="1" ${active ? "" : "hidden"} aria-live="off">
      <span class="ly-gap-dots" aria-hidden="true"><span></span><span></span><span></span></span>
      <span class="ly-gap-label">${escapeText(kindLabel)}${secLeft > 0 ? ` · ${secLeft}s` : ""}</span>
    </div>`;
  }

  function instrumentalTrackBadgeHTML(sourceName = "") {
    return `<div class="ly-instrumental-badge" data-lyrics-mode="INSTRUMENTAL">
      <div class="ly-inst-icon" aria-hidden="true"><span class="material-symbols-outlined">music_note</span></div>
      <strong>Instrumental Track</strong>
      <p>No sung vocals were detected for this recording${sourceName ? ` (${escapeText(sourceName)})` : ""}.</p>
    </div>`;
  }

  function updateInstrumentalGapDOM(box, gap) {
    if (!box) return;
    let el = box.querySelector('[data-ly-gap="1"]');
    if (!gap || !gap.isInstrumentalGap) {
      if (el) {
        el.hidden = true;
        el.classList.remove("is-active");
      }
      return;
    }
    if (!el) {
      const anchor = box.querySelector("[data-ly]");
      if (!anchor) return;
      const tmp = document.createElement("div");
      tmp.innerHTML = instrumentalGapBannerHTML(gap);
      el = tmp.firstElementChild;
      if (el && anchor.parentNode) {
        anchor.parentNode.insertBefore(el, anchor);
      }
    }
    if (!el) return;
    el.hidden = false;
    el.classList.add("is-active");
    const kindLabel = gap.kind === "intro" ? "Intro" : "Instrumental break";
    const secLeft = gap.remainingMs > 0 ? Math.max(1, Math.ceil(gap.remainingMs / 1000)) : 0;
    const labelEl = el.querySelector(".ly-gap-label");
    const nextText = `${kindLabel}${secLeft > 0 ? ` · ${secLeft}s` : ""}`;
    if (labelEl && labelEl.textContent !== nextText) {
      labelEl.textContent = nextText;
    }
  }

  function bindCalibratorControls(box, onOffsetChanged, getTrack) {
    if (!box) return;
    const Cache = root.MuchiLyricsCache;
    if (!Cache) return;
    box._muchiCalOnChanged = onOffsetChanged;
    box._muchiCalGetTrack = getTrack;
    const syncLabels = (ms) => {
      const text = Cache.formatSyncOffsetLabel(ms);
      document.querySelectorAll("[data-ly-offset-reset]").forEach((btn) => {
        if (btn.textContent !== text) btn.textContent = text;
        btn.setAttribute("aria-label", `Current timing offset ${text}`);
      });
    };

    box.querySelectorAll("[data-ly-offset-step]").forEach((btn) => {
      if (btn._muchiCalBound) return;
      btn._muchiCalBound = true;
      btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const step = Number(btn.getAttribute("data-ly-offset-step")) || 0;
        const trk = typeof box._muchiCalGetTrack === "function" ? box._muchiCalGetTrack() : null;
        const next = trk && typeof Cache.stepTrackSyncOffsetMs === "function"
          ? Cache.stepTrackSyncOffsetMs(trk, step)
          : Cache.stepSyncOffsetMs(step);
        syncLabels(next);
        if (typeof box._muchiCalOnChanged === "function") box._muchiCalOnChanged(next);
      });
    });

    box.querySelectorAll("[data-ly-offset-reset]").forEach((btn) => {
      if (btn._muchiCalBound) return;
      btn._muchiCalBound = true;
      btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const trk = typeof box._muchiCalGetTrack === "function" ? box._muchiCalGetTrack() : null;
        const next = trk && typeof Cache.setTrackSyncOffsetMs === "function"
          ? Cache.setTrackSyncOffsetMs(trk, 0)
          : Cache.setSyncOffsetMs(0);
        syncLabels(next);
        if (typeof box._muchiCalOnChanged === "function") box._muchiCalOnChanged(next);
      });
    });
  }

  const api = {
    MANUAL_SCROLL_PAUSE_MS,
    markProgrammaticScroll,
    isAutoScrollPaused,
    clearManualScrollPause,
    pauseAutoScrollForUser,
    bindLyricsScrollOverride,
    calibratorControlsHTML,
    instrumentalGapBannerHTML,
    instrumentalTrackBadgeHTML,
    updateInstrumentalGapDOM,
    bindCalibratorControls,
  };

  root.MuchiLyricsView = api;
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
