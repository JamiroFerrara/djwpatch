// update-check.js - the in-app UPDATE NOTICE (docs/licensing.md section 6). NOT auto-update (deferred to 1.1+ per
// the launch plan (business/launch-plan.html, kept outside the repo): Windows publisherName pinning + the asar:false layout make electron-updater risky before the
// Windows cert is chosen). This just fetches a static latest.json on our domain and, if it names a newer version,
// surfaces a "Download" link. Deliberately separate from license.js: an update notice is not license logic.
//
// Dependency-free (Node >=18 fetch). Silent on ANY failure - a missing/served-500 latest.json must never bother the user.

// The published release manifest (LICENSING-SPEC 6). A hand-edited static file on the landing host:
//   { "version": "1.13.2", "url": "https://djwaveforms.com/#pricing", "notes": "one-liner" }
// This is the DEFAULT, not an env read, because the packaged app spawns server.js with no such env - an env-only
// URL left the update check silently dead in every shipped build. Env still overrides so a staging host can be
// pointed at without editing source; DJWF_LATEST_URL="" disables the check entirely.
const LATEST_URL = process.env.DJWF_LATEST_URL != null ? process.env.DJWF_LATEST_URL : "https://djwaveforms.com/latest.json";
const FETCH_TIMEOUT_MS = 10000;

// Compare two dotted numeric versions. Returns true iff a > b. ~semver for our own X.Y.Z tags (no pre-release
// tags are ever published for this app), tolerant of a leading "v" and of differing segment counts.
export function semverGt(a, b) {
  const parse = (s) => String(s || "").trim().replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const pa = parse(a), pb = parse(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x > y) return true;
    if (x < y) return false;
  }
  return false;   // equal
}

export function createUpdateCheck(deps = {}) {
  const currentVersion = deps.currentVersion || "0.0.0";
  const fetchFn = deps.fetch || globalThis.fetch;
  const log = deps.log || (() => {});
  const url = deps.url != null ? deps.url : LATEST_URL;
  const onChange = deps.onChange || (() => {});
  // The store links (store-channel.js) ride the same daily pass: stores.json beside latest.json.
  const storesUrl = deps.storesUrl != null ? deps.storesUrl : (url ? url.replace(/latest\.json$/, "stores.json") : "");
  const onStores = deps.onStores || (() => {});

  let info = null;      // { version, url } when a NEWER public release exists; null otherwise
  let timer = null;

  async function fetchJson(from) {
    if (!from || typeof fetchFn !== "function") return null;
    const ctrl = new AbortController();
    const t = setTimeout(() => { try { ctrl.abort(); } catch {} }, FETCH_TIMEOUT_MS);
    try {
      const res = await fetchFn(from, { headers: { "Accept": "application/json" }, signal: ctrl.signal });
      if (!res.ok) return null;
      const data = await res.json();
      return data && typeof data === "object" ? data : null;
    } catch { return null; }
    finally { clearTimeout(t); }
  }

  // One check pass. Sets `info` and notifies ONLY when the published version is strictly newer than ours; a
  // downgrade or an equal version clears any stale notice. Returns { ok, update }: ok=false when the check could
  // not RUN (no URL configured, or latest.json unreachable/invalid) - the Settings "Check now" button says so,
  // while the background timer stays silent on failure (keeps whatever we last knew) exactly as before.
  async function check() {
    if (!url) return { ok: false, update: getUpdate() };
    fetchJson(storesUrl).then((s) => { if (s && storesUrl !== url) onStores(s); }).catch(() => {});
    const data = await fetchJson(url);
    if (!data || !data.version) return { ok: false, update: getUpdate() };
    const newer = semverGt(data.version, currentVersion);
    const next = newer ? { version: String(data.version), url: String(data.url || url), notes: data.notes ? String(data.notes) : "" } : null;
    const changed = JSON.stringify(next) !== JSON.stringify(info);
    info = next;
    if (changed) { log("info", newer ? ("update available: " + data.version) : "up to date", { current: currentVersion }); onChange(getUpdate()); }
    return { ok: true, update: getUpdate() };
  }

  // { version, url } (drop the notes for the head injection / WS payload) or null.
  function getUpdate() { return info ? { version: info.version, url: info.url } : null; }

  // First check 2 min after listen, then every 24h. Unref'd so it never holds the process open. No-op if no URL.
  function start() {
    if (timer || !url) return;
    setTimeout(() => { check().catch(() => {}); }, 120000).unref?.();
    timer = setInterval(() => { check().catch(() => {}); }, 24 * 60 * 60 * 1000);
    timer.unref?.();
  }
  function stop() { if (timer) { clearInterval(timer); timer = null; } }

  return { check, getUpdate, start, stop };
}
