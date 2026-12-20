// Runs before the page is painted: applies the saved (or system) colour theme so there is no light/dark flash.
(function () {
  var t = null;
  try { t = localStorage.getItem("ssa-theme"); } catch (e) { /* storage may be blocked */ }
  if (t !== "dark" && t !== "light") t = (window.matchMedia && matchMedia("(prefers-color-scheme: dark)").matches) ? "dark" : "light";
  document.documentElement.setAttribute("data-theme", t);
})();
