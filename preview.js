"use strict";
/* Isolated HTML artifact preview shell.
   The app frames /preview with sandbox="allow-scripts" (opaque
   origin), then postMessages the artifact document. This shell puts
   it in a nested sandboxed srcdoc frame. The /preview response CSP
   (functions/preview.js) allows inline script/style for the nested
   document while closing network, forms, workers and navigation;
   the app shell CSP stays strict. */
(function () {
  var received = false;
  window.addEventListener("message", function (event) {
    if (received || event.source !== window.parent) return;
    var data = event.data;
    if (!data || data.type !== "fteen-html-preview" ||
        typeof data.html !== "string" || !data.html ||
        data.html.length > 1100000) return;
    received = true;
    var frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("referrerpolicy", "no-referrer");
    frame.title = "HTML preview";
    frame.style.cssText = "border:0;width:100%;height:100%;display:block;background:#fff";
    frame.srcdoc = data.html;
    document.body.textContent = "";
    document.body.appendChild(frame);
  });
  if (window.parent !== window) {
    window.parent.postMessage({ type: "fteen-html-preview-ready" }, "*");
  }
})();
