/* Apply saved language/theme before first paint (no flash).
   External file (not inline) so CSP can forbid inline scripts. */
(function () {
  try {
    var p = JSON.parse(localStorage.getItem("alwakil_prefs_v1") || "{}");
    if (!p || typeof p !== "object") p = {};
    var lang = p.lang === "en" ? "en" : "ar";
    var theme = (p.theme === "light" || p.theme === "dark") ? p.theme
      : (window.matchMedia && matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === "ar" ? "rtl" : "ltr";
    document.documentElement.dataset.theme = theme;
  } catch (e) { /* defaults in markup apply */ }
})();
