// prefs.js - the client's settings, kept by the SERVER (docs/library.md 7). Loaded first, before colors.js and app.js.
//
// Nothing the app remembers lives in the browser. The server injects the two settings documents into the page at
// serve time (window.__UI__: `shared` = ui.json in the data folder, everything the user chose - waveform styles and
// presets, toggles, column order and visibility, panel state; `local` = ui-local.json on this computer, everything
// measured from this screen - deck size, column widths, mixer layout, window bounds). A change is one debounced POST;
// the server persists it through store.js and pushes it to any other open window. localStorage was the third storage
// model next to the data folder's two layers: it could not be backed up, a port or profile change lost it silently,
// and the data folder never saw it (decided 2026-09-08).
(function () {
  const U = window.__UI__ || {};
  const S = U.shared || {}, L = U.local || {};
  const LOCAL = new Set(U.localKeys || []);
  const bag = (k) => (LOCAL.has(k) ? L : S);
  let pending = {}, timer = null;
  const flush = () => {
    timer = null;
    const body = pending; pending = {};
    if (!Object.keys(body).length) return;
    try { fetch("/api/ui", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), keepalive: true }).catch(() => {}); } catch (e) {}
  };
  const queue = (k, v) => { pending[k] = v; clearTimeout(timer); timer = setTimeout(flush, 250); };
  window.addEventListener("pagehide", () => { if (timer) { clearTimeout(timer); flush(); } });
  window.uiPrefs = {
    get(k) { const v = bag(k)[k]; return v === undefined || v === null ? null : String(v); },
    set(k, v) { const s = String(v); bag(k)[k] = s; queue(k, s); },
    remove(k) { delete bag(k)[k]; queue(k, null); },
    // another window changed a setting (the server's push): keep the in-memory copy current; the look follows at the next read
    apply(changes) { for (const k of Object.keys(changes || {})) { if (changes[k] === null) delete bag(k)[k]; else bag(k)[k] = String(changes[k]); } },
  };
  // ONE-TIME IMPORT of what this browser's localStorage still holds, on this computer's first boot with this build
  // (migrations.js names the sunset). Applied in memory at once so the first paint already has the old look, then sent;
  // a shared key another computer already set is kept, the browser's copy is cleared once the server has it.
  if (U.importNeeded) {
    try {
      const all = {};
      for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k) all[k] = localStorage.getItem(k); }
      for (const k of Object.keys(all)) if (bag(k)[k] === undefined) bag(k)[k] = all[k];
      fetch("/api/ui/import", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(all) })
        .then((r) => { if (r.ok) try { localStorage.clear(); } catch (e) {} }).catch(() => {});
    } catch (e) {}
  }
})();
