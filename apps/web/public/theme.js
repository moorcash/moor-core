// Runs before the stylesheet and the app, so the saved theme is on <html> at first paint and nothing flashes.
// A plain file rather than an inline snippet, so the Content-Security-Policy can stay script-src 'self'.
// src/theme.ts reads and writes the same key; keep the two in step.
/* global document, window */
(function () {
  var pref = 'light';
  try {
    var saved = localStorage.getItem('moor.theme');
    if (saved === 'dark' || saved === 'system') pref = saved;
  } catch {
    // Storage blocked: stay on the default.
  }
  var dark =
    pref === 'dark' ||
    (pref === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  var theme = dark ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', theme);
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', dark ? '#0a0b0b' : '#f5f6f4');
})();
