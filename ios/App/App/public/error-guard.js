(function () {
  "use strict";
  function handleResourceError(target) {
    if (!target || !target.tagName) return;
    if (target.tagName === "SCRIPT" && target.dataset && target.dataset.ytApi === "1") {
      console.warn("YouTube iframe API failed to load");
      return;
    }
    if (target.tagName !== "IMG" || !target.dataset || !target.dataset.err) return;
    var mode = target.dataset.err;
    var rawSrc = target.getAttribute("src") || "";
    if (mode === "cover") {
      if (target.dataset.errDone === "1" || rawSrc.indexOf("/cover-default.jpg") !== -1) return;
      target.dataset.errDone = "1";
      target.src = "/cover-default.jpg";
      return;
    }
    if (mode === "np-cover") {
      if (target.dataset.errDone === "1" || rawSrc.indexOf("/cover-default.jpg") !== -1) return;
      if (typeof window.handleNpCoverErr === "function") {
        window.handleNpCoverErr(target);
      } else if (typeof window.handleImgErr === "function") {
        window.handleImgErr(target);
      } else {
        target.dataset.errDone = "1";
        target.src = "/cover-default.jpg";
      }
      return;
    }
    if (mode === "img-err") {
      if (target.dataset.errDone === "1" || rawSrc.indexOf("/cover-default.jpg") !== -1) return;
      if (typeof window.handleImgErr === "function") {
        window.handleImgErr(target);
      } else {
        target.dataset.errDone = "1";
        target.src = "/cover-default.jpg";
      }
      return;
    }
    if (mode === "hide") {
      target.style.display = "none";
      return;
    }
    if (mode === "hide-show-next") {
      target.style.display = "none";
      if (target.nextElementSibling) {
        target.nextElementSibling.style.display = "inline-flex";
      }
      return;
    }
    if (mode === "remove-banner") {
      var parent = target.parentElement;
      target.remove();
      if (parent) parent.classList.remove("has-img");
    }
  }

  window.addEventListener("error", function (e) {
    if (!e) return;
    if (e.target && e.target !== window && e.target.tagName) {
      handleResourceError(e.target);
      return;
    }
    if (
      e.message === "Script error." ||
      e.message === "Script error" ||
      (e.filename && location.host && !e.filename.includes(location.host) && !e.filename.startsWith("/"))
    ) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return true;
    }
  }, true);

  window.addEventListener("unhandledrejection", function (e) {
    if (!e) return;
    var msg = e.reason && (e.reason.message || String(e.reason));
    if (msg && (msg.includes("Script error") || msg.includes("ResizeObserver loop") || msg.includes("AbortError"))) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  });

  window.onerror = function (msg, url) {
    if (
      msg === "Script error." ||
      msg === "Script error" ||
      (url && location.host && !url.includes(location.host) && !url.startsWith("/"))
    ) {
      return true;
    }
  };
})();
