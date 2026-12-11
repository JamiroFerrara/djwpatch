// license.js - THE license system: activation, soft machine binding, the licensed/grace/trial state machine, the provider adapter (Lemon Squeezy keys, DJW- store serials).
// All license logic lives here. Decisions LOCKED in docs/licensing.md:
//   - Activate once online, cache in license.json, NEVER block offline.
//   - Status is decided at START and while the app runs only moves up; only the user's Deactivate moves it down.
//   - A start downgrades ONLY on a recorded disabled/expired answer or after 14 days of grace; never on network errors.
//   - Binding = a soft HMAC of hostname/username/platform: a mismatch enters GRACE and self-heals, never hard-locks.
//   - Every URL derives from LICENSE_API. All I/O, clock and os are injectable (test/license.test.js).

import os_ from "node:os";
import fs from "node:fs";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { dataPath, readJsonSafe, writeJsonAtomic } from "./data-store.js";
import { looksLikeSerial, parseSerial } from "./serial-format.js";

// ---- constants ---------------------------------------------------------------------------------------------
const LICENSE_API = "https://api.lemonsqueezy.com/v1/licenses";   // the SINGLE provider lock-in point (LICENSING-SPEC 2.4)
// STORE SERIALS (DJW-...) go to our own checker, which answers in the LS shape (docs/licensing.md 11). The provider is read off the key's shape.
const SERIAL_API = "https://license.djwaveforms.com/v1";
const SERIAL_PRODUCT = "dj-waveforms";
// Accepted LS ids, HARDCODED (the packaged server gets no env). The store id rejects every foreign key; the PRODUCT id is the live product's
// (our test-mode keys are rejected too). Tests inject deps.productId/deps.storeId; an env override would be a bypass.
const LS_STORE_ID = 425645;    // the "DJ Waveforms" store
const LS_PRODUCT_ID = 1344066; // the live "DJ Waveforms" product

const GRACE_MS = 14 * 24 * 60 * 60 * 1000;   // 14-day self-healing grace after a bind mismatch (LICENSING-SPEC 2.2)
const DAY_MS = 24 * 60 * 60 * 1000;
const LS_TIMEOUT_MS = 10000;                 // 10s abort on every LS call; a timeout is "transient", changes nothing

// Trial gate thresholds (LICENSING-SPEC 3). 15 min of CONTINUOUS playback -> one pause; warning 60s before.
export const TRIAL_WARN_SEC = 840;    // 14:00 - the non-blocking "pauses in 60s" toast
export const TRIAL_LIMIT_SEC = 900;   // 15:00 - pause every playing deck, then reset the counter

// ---- state-file seal: license.json carries a whole-file HMAC `sig`; an unverified file is ignored. A SURFACE seal (the secret ships):
// stops hand-editing. No machine identity in it (a copied license must land in GRACE, not vanish). ----
const FILE_SIG_SECRET = "djwf-file-sig-v1|dj-waveforms";
function stableStringify(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return "[" + v.map(stableStringify).join(",") + "]";
  return "{" + Object.keys(v).sort().filter((k) => v[k] !== undefined)
    .map((k) => JSON.stringify(k) + ":" + stableStringify(v[k])).join(",") + "}";
}
// Exported for tests (hand-built fixture files need a valid seal). Machine-independent on purpose.
export function _fileSig(rec) {
  const { sig, ...rest } = (rec && typeof rec === "object") ? rec : {};
  return crypto.createHmac("sha256", FILE_SIG_SECRET).update(stableStringify(rest)).digest("hex");
}

// ---- trial counter (PURE): per CONTINUOUS playback run, reset when everything stops. Returns { runSec, event: null | "warning" (840) | "interrupt" (900),
// waitIdle }. waitIdle (every trial start): nothing counts until every deck has stopped once, so a set already playing is never paused. ----
// known=false (Live not connected yet, decks still loading): play state is unknown, so a waitIdle keeps waiting.
export function trialStep(runSec, anyPlaying, waitIdle = false, known = true) {
  if (waitIdle && (anyPlaying || !known)) return { runSec: 0, event: null, waitIdle: true };
  if (!anyPlaying) return { runSec: 0, event: null };   // all decks stopped -> reset the run (and ends any waitIdle)
  const next = runSec + 1;
  if (next >= TRIAL_LIMIT_SEC) return { runSec: 0, event: "interrupt" };
  if (next === TRIAL_WARN_SEC) return { runSec: next, event: "warning" };
  return { runSec: next, event: null };
}

// ---- factory ------------------------------------------------------------------------------------------------
export function createLicense(deps = {}) {
  const os = deps.os || os_;
  const fetchFn = deps.fetch || globalThis.fetch;
  const now = deps.now || (() => Date.now());
  const log = deps.log || (() => {});
  const api = deps.api || LICENSE_API;
  const serialApi = deps.serialApi || SERIAL_API;
  const productId = deps.productId != null ? deps.productId : LS_PRODUCT_ID;
  const storeId = deps.storeId != null ? deps.storeId : LS_STORE_ID;
  const sealed = (v) => !!v && typeof v === "object" && v.sig === _fileSig(v);
  // Injectable storage; default = license.json via data-store.js (never the repo or a synced folder). The seal is checked INSIDE the read,
  // so a damaged file that still parses falls back to the good .bak. write() returns false on failure (disk full, read-only).
  const store = deps.store || (() => {
    const filePath = dataPath("license.json");
    return {
      read: () => readJsonSafe(filePath, null, sealed),
      write: (obj) => writeJsonAtomic(filePath, obj),
      remove: () => { for (const f of [filePath, filePath + ".bak", filePath + ".tmp"]) { try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch {} } },
    };
  })();

  let lic = null;               // parsed license.json (or null = no license file)
  let status = "trial";         // derived: "licensed" | "grace" | "trial"
  const changeCbs = [];
  let bgTimer = null;

  // ---- helpers ----------------------------------------------------------------------------------------------
  const nowIso = () => new Date(now()).toISOString();
  const maskKey = (k) => (k && k.length > 4 ? "..." + k.slice(-4) : (k || null));
  function osInfo() {
    let username = "user";
    try { username = (os.userInfo && os.userInfo().username) || "user"; } catch {}
    return { hostname: (os.hostname && os.hostname()) || "host", username, platform: (os.platform && os.platform()) || "unknown" };
  }
  // MACHINE IDENTITY (three reviews 2026-10-18). `bind` = HMAC over the computer NAME, the original recipe, which every build reads and which is
  // NEVER rewritten, so an old and a new build on one computer keep agreeing. `hwBind` (macOS) = HMAC over the hardware UUID (IOPlatformUUID):
  // unchanged by renames, networks and Bonjour, so it carries the license through every name change. Either one matching = this computer;
  // a file without hwBind gets it added once. The hardware id is never sent anywhere and can only RECOGNISE this Mac, never reject it
  // (it widens what matches, unlike the hardware fingerprint rejected in section 9).
  // Names: macOS's os.hostname() follows the network (DHCP / reverse DNS) and Bonjour renames a clashing Mac (Mac -> Mac-2; a name already ending
  // in a number jumps randomly), so no rule on a name's SHAPE is right ("LY-2102-025" is a real name). The name of record is "<LocalHostName>.local"
  // exactly (what old builds bound to on a quiet network). Accepted: every name this Mac answers to; for a file made BEFORE hwBind existed, also
  // its Bonjour -2..-9 family, as a one-time bridge until hwBind is added.
  const readMacNames = deps.macNames || (deps.os ? () => ({}) : () => {
    const get = (k) => { try { return execFileSync("/usr/sbin/scutil", ["--get", k], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim() || null; } catch { return null; } };
    return { local: get("LocalHostName"), computer: get("ComputerName") };
  });
  const readHwId = deps.hwId || (deps.os ? () => null : () => {
    if (os.platform() !== "darwin") return null;
    try {
      const out = execFileSync("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
      const m = /"IOPlatformUUID"\s*=\s*"([0-9A-Fa-f-]{36})"/.exec(out);
      return m ? m[1].toUpperCase() : null;
    } catch { return null; }
  });
  // A VM / Hackintosh placeholder UUID is shared by many machines: it is no hardware id at all.
  const PLACEHOLDER_UUIDS = new Set(["00000000-0000-0000-0000-000000000000", "03000200-0400-0500-0006-000700080009", "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF"]);
  let macNames = null, hwId = null, hwTries = 0;   // scutil once per process; ioreg until it answers (3 tries: a failure is not cached)
  function hw() {
    if (hwId || hwTries >= 3) return hwId;
    hwTries++;
    let id = null;
    for (let i = 0; i < 2 && !id; i++) { try { id = readHwId() || null; } catch { id = null; } }   // one immediate retry: never start a grace over a hiccup
    if (id && PLACEHOLDER_UUIDS.has(String(id).toUpperCase())) { hwTries = 3; return null; }
    hwId = id;
    return hwId;
  }
  function bonjourFamily(name) {
    const bases = [name, name.replace(/-[2-9]$/, "")];
    const out = [];
    for (const b of new Set(bases)) { out.push(b); for (let k = 2; k <= 9; k++) out.push(b + "-" + k); }
    return out.flatMap((n) => [n + ".local", n]);
  }
  function machineNames() {
    const m = osInfo();
    if (m.platform !== "darwin") return { record: m.hostname, display: m.hostname, exact: [m.hostname], all: [m.hostname] };
    if (!macNames) macNames = readMacNames() || {};
    const bare = m.hostname.replace(/\.local$/i, "");
    const record = macNames.local ? macNames.local + ".local" : m.hostname;
    const exact = [...new Set([record, macNames.local, macNames.computer, m.hostname, bare].filter(Boolean))];
    const all = [...new Set([...exact, ...(macNames.local ? bonjourFamily(macNames.local) : [])])];
    return { record, display: macNames.local || bare, exact, all };
  }
  function hostname() { return machineNames().record; }
  function displayName() { return machineNames().display; }   // what support sees; the bind never uses it

  // Machine binding: sha256 of a stable machine tuple, then HMAC over key + instanceId. Deterministic.
  function bindFor(key, instanceId, name) {
    const m = osInfo();
    const secret = crypto.createHash("sha256").update("djwf-bind-v1|" + name + "|" + m.username + "|" + m.platform).digest("hex");
    return crypto.createHmac("sha256", secret).update(String(key) + "|" + String(instanceId)).digest("hex");
  }
  function computeBind(key, instanceId) { return bindFor(key, instanceId, hostname()); }
  // Over the KEY only (not the instance): a heal by any build, which changes the instance, leaves it valid (fourth review).
  function hwBindFor(key) {
    const id = hw();
    if (!id) return null;
    const secret = crypto.createHash("sha256").update("djwf-hwbind-v2|" + id + "|" + osInfo().username).digest("hex");
    return crypto.createHmac("sha256", secret).update(String(key)).digest("hex");
  }
  // The binds a fresh record carries on this computer.
  function bindsFor(key, instanceId) { const hb = hwBindFor(key); return { bind: computeBind(key, instanceId), ...(hb ? { hwBind: hb } : {}) }; }
  // Does a record belong to this computer? "hw"; else "name" (any name this Mac answers to); else "family" (the Bonjour bridge, only for a
  // file with no hwBind yet); else null.
  function bindMatch(rec) {
    if (rec.hwBind && rec.hwBind === hwBindFor(rec.key)) return "hw";
    if (!rec.bind) return null;
    const fits = (n) => bindFor(rec.key, rec.instanceId, n) === rec.bind;
    const names = machineNames();
    if (names.exact.some(fits)) return "name";
    if (!rec.hwBind && names.all.some(fits)) return "family";
    return null;
  }
  // Sent to the serial checker only, so a reinstall on the same computer gets its slot back. A hash: the hardware id (or the name) never leaves.
  function machineId() {
    const m = osInfo(), id = hw();
    const src = id ? "djwf-machine-v2|" + id + "|" + m.username : "djwf-machine-v1|" + hostname() + "|" + m.username + "|" + m.platform;
    return crypto.createHash("sha256").update(src).digest("hex").slice(0, 32);
  }
  // Seal + write a record. false = NOT saved (disk full, read-only): the caller must not pretend it was.
  function writeRec(rec) {
    try { rec.sig = _fileSig(rec); return store.write(rec) !== false; }
    catch (e) { log("warn", "license.json write failed", { error: String(e && e.message || e) }); return false; }
  }
  function persist() { if (lic && !writeRec(lic)) log("warn", "license.json write failed"); }

  function fireChange() { const st = getState(); for (const cb of changeCbs) { try { cb(st); } catch {} } }
  function setStatus(next) { if (next !== status) { status = next; log("info", "state -> " + next, { key: maskKey(lic && lic.key) }); fireChange(); } }

  function graceMsLeft() {
    if (!lic || !lic.graceStartedAt) return GRACE_MS;
    const started = Date.parse(lic.graceStartedAt);
    if (!Number.isFinite(started)) return GRACE_MS;
    return GRACE_MS - (now() - started);
  }

  // Classify the in-memory license: sets graceStartedAt on the first bind mismatch, clears it when the bind matches again. Never throws or networks.
  function classify() {
    if (!lic || !lic.key || !lic.instanceId) return "trial";
    if (lic.disabled) return "trial";                        // key was found disabled/expired by a prior validate
    const how = bindMatch(lic);
    if (how) {
      let dirty = !!lic.graceStartedAt;
      lic.graceStartedAt = null;                                           // back on the bound machine -> leave grace
      // A NAME match on this Mac (re)writes the hardware binding: missing, or stale after a logic-board swap. A Bonjour-family match does not
      // (a file copied from "Studio" to a sibling "Studio-2" must not be adopted for good).
      if (how === "name") {
        const hb = hwBindFor(lic.key);
        if (hb && hb !== lic.hwBind) { lic.hwBind = hb; dirty = true; log("info", "hardware binding set"); }
      }
      if (dirty) persist();
      return "licensed";
    }
    // bind mismatch (copied file / renamed machine) -> grace, then trial only after 14 days without healing
    // A grace stamped in the future (the clock was set ahead) counts from now: it can neither end early nor last forever.
    const started = lic.graceStartedAt ? Date.parse(lic.graceStartedAt) : NaN;
    if (!Number.isFinite(started) || started > now()) { lic.graceStartedAt = nowIso(); persist(); }
    return graceMsLeft() > 0 ? "grace" : "trial";
  }

  // ---- provider adapter (LS, or the serial checker in LS's shape): { transient, status, data }; transient (network/timeout/429/5xx/unparseable)
  // = change NOTHING. A 4xx JSON answer is acted on. ----
  async function lsPost(pathSuffix, body) {
    if (typeof fetchFn !== "function") return { transient: true, status: null, data: null };
    const serial = looksLikeSerial(body.license_key);
    if (serial) body = pathSuffix === "/activate" ? { ...body, machine: machineId() } : body;
    const ctrl = new AbortController();
    const timer = setTimeout(() => { try { ctrl.abort(); } catch {} }, LS_TIMEOUT_MS);
    try {
      const res = await fetchFn((serial ? serialApi : api) + pathSuffix, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "application/json" },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const st = res.status;
      if (st >= 500 || st === 429) return { transient: true, status: st, data: null };   // provider hiccup or rate limit -> never downgrade
      let data = null;
      try { data = await res.json(); } catch { data = null; }
      if (data == null || typeof data !== "object") return { transient: true, status: st, data: null };
      return { transient: false, status: st, data };
    } catch { return { transient: true, status: null, data: null }; }      // fetch throw = offline / DNS / abort
    finally { clearTimeout(timer); }
  }
  const lsActivate = (key, name) => lsPost("/activate", { license_key: key, instance_name: name });
  const lsValidate = (key, instanceId) => lsPost("/validate", { license_key: key, instance_id: instanceId });
  const lsDeactivate = (key, instanceId) => lsPost("/deactivate", { license_key: key, instance_id: instanceId });

  // A paying user is dropped ONLY by an explicit disabled/expired status on the key (a refund, a chargeback). Never by "not found", a
  // missing field or an error text we do not know: a key that activated existed, so those answers can only be the provider's own fault
  // (an outage, a migration, an API change) and must never drop every buyer at once (review 2026-10-18; amends 2.3).
  function keyDeadReason(data) {
    const st = data && data.license_key && data.license_key.status;
    return st === "disabled" || st === "expired" ? st : null;
  }
  function usageExhausted(licenseKey) {
    const lim = licenseKey && Number(licenseKey.activation_limit);
    const use = licenseKey && Number(licenseKey.activation_usage);
    return Number.isFinite(lim) && lim > 0 && Number.isFinite(use) && use >= lim;
  }
  // A key must be for OUR store/product, checked on the USER's activate ONLY: every kept license.json passed it, so a later check protects
  // nothing and could only drop every buyer if the provider renumbers its ids (a Stripe migration). Later answers just log a mismatch.
  function wrongProduct(meta, key) {
    if (looksLikeSerial(key)) return !meta || meta.product !== SERIAL_PRODUCT;
    return (productId && Number(meta && meta.product_id) !== Number(productId)) || (storeId && Number(meta && meta.store_id) !== Number(storeId));
  }
  function noteForeign(meta) {
    if (looksLikeSerial(lic && lic.key) || !meta) return;
    if ((productId && meta.product_id != null && Number(meta.product_id) !== Number(productId)) || (storeId && meta.store_id != null && Number(meta.store_id) !== Number(storeId))) {
      log("warn", "license server reports other store/product ids (kept licensed)", { store: meta.store_id, product: meta.product_id });
    }
  }

  // Turn a raw LS activate failure into a human-readable, actionable error string (LICENSING-SPEC 2.5).
  function activateErrorFor(data) {
    const err = String((data && data.error) || "");
    if (/activation limit/i.test(err) || usageExhausted(data && data.license_key)) {
      const lim = Number(data && data.license_key && data.license_key.activation_limit) || 3;
      return "This license key has reached its device limit (" + lim + "). Open Settings on another computer and click Deactivate to free a slot, or contact support to raise the limit.";
    }
    if (keyDeadReason(data) === "disabled") return "This license key has been disabled. If you think this is a mistake, contact support.";
    if (keyDeadReason(data) === "expired") return "This license key has expired.";
    if (/not\s*found|does\s*not\s*exist|invalid/i.test(err)) return "That license key was not found. Check for a typo, or copy it again from your purchase receipt.";
    return err || "Could not activate this key. Please try again, or contact support.";
  }
  function transientError(r) {
    if (r.status === 429) return "Too many activation attempts from this network. Wait a minute and try again.";
    if (status !== "trial") return "Could not reach the license server. The app keeps working; try again when you are online.";
    return "Activation needs the internet once. You are on the free trial until this device can reach the license server - the trial keeps working in the meantime.";
  }
  const SAVE_ERROR = "Could not save the license on this computer (is the disk full?). Free some space and activate again - nothing was used up.";

  // ONE license operation at a time (activate, deactivate, the background check): a double click or a check racing the user can
  // never take two slots or land an old answer on a new license.
  let chain = Promise.resolve();
  function queued(fn) { const p = chain.then(fn); chain = p.catch(() => {}); return p; }

  // ---- public API -------------------------------------------------------------------------------------------

  // Read + classify SYNCHRONOUSLY at boot (no network) for the first page's head injection. The ONLY place status can go down
  // (besides the user's Deactivate): a running app only ever moves up.
  function initLicense() {
    try { lic = store.read(); } catch { lic = null; }
    if (lic && typeof lic !== "object") lic = null;
    // Unsealed license.json is ignored (kept on disk for support). The default store already skips it and falls back to .bak.
    if (lic && !sealed(lic)) { log("warn", "license.json seal invalid - ignoring the file", { key: maskKey(lic.key) }); lic = null; }
    status = classify();
    log("info", "init -> " + status, { key: maskKey(lic && lic.key) });
    return status;
  }

  function getState() {
    return {
      status,
      email: (lic && lic.email) || null,
      maskedKey: (lic && lic.key) ? maskKey(lic.key) : null,   // in the trial: a key is kept here, and Activate with an empty field uses it
      graceDaysLeft: status === "grace" ? Math.max(0, Math.ceil(graceMsLeft() / DAY_MS)) : null,
    };
  }

  function onChange(cb) { if (typeof cb === "function") changeCbs.push(cb); }

  function goLicensed() { if (status === "licensed") fireChange(); else setStatus("licensed"); }

  // USER activation from Settings: activate, SAVE, then licensed. An empty key means the key kept on this computer. Returns { ok, error }; never throws.
  const OOPS = "Something went wrong with the license check. Please try again, or contact support.";
  const safely = (fn) => queued(async () => { try { return await fn(); } catch (e) { log("warn", "license operation failed", { error: String(e && e.message || e) }); return { ok: false, error: OOPS }; } });
  function activate(rawKey) { return safely(() => activateNow(rawKey)); }
  async function activateNow(rawKey) {
    let key = String(rawKey || "").trim() || (lic && lic.key) || "";
    if (looksLikeSerial(key)) {
      const p = parseSerial(key);
      if (!p.ok) return { ok: false, error: "That serial does not check out. Compare it with your purchase email character by character (it reads O as zero and I or L as one)." };
      key = p.canonical;
    } else if (!key || /\s/.test(key) || key.length < 8 || key.length > 100) {
      return { ok: false, error: "That does not look like a license key. Paste the full key from your receipt (no extra spaces)." };
    }
    if (lic && lic.key === key && status === "licensed" && !lic.disabled) return { ok: true };   // already active here: never spend a second slot
    // The key kept here, on this computer: ask first (no slot). Valid -> licensed again (an owner re-enable, an ended grace on a matching bind).
    if (lic && lic.key === key && lic.instanceId && bindMatch(lic)) {
      const cur = lic;
      const v = await lsValidate(key, lic.instanceId);
      log("info", "activate (validate) " + maskKey(key), { transient: v.transient, valid: v.data && v.data.valid });
      if (v.transient) return { ok: false, error: transientError(v) };
      if (lic === cur && v.data && v.data.valid) {
        if (wrongProduct(v.data.meta, key)) return { ok: false, error: "This key is for a different product." };   // a real activate would refuse it too, after taking a slot
        const rec = { ...lic, lastValidatedAt: nowIso(), disabled: null };
        if (!writeRec(rec)) return { ok: false, error: SAVE_ERROR };
        lic = rec;
        status = classify();
        fireChange();
        return { ok: true };
      }
    }
    const r = await lsActivate(key, displayName());
    log("info", "activate " + maskKey(key), { transient: r.transient, httpStatus: r.status, activated: r.data && r.data.activated });
    if (r.transient) return { ok: false, error: transientError(r) };
    if (!r.data || !r.data.activated) return { ok: false, error: activateErrorFor(r.data) };
    const meta = r.data.meta || {};
    const inst = r.data.instance || {};
    if (!inst.id) return { ok: false, error: "Unexpected response from the license server. Please try again." };
    if (wrongProduct(meta, key)) {
      try { await lsDeactivate(key, inst.id); } catch {}   // best-effort: don't burn a slot on their (wrong-product) key
      return { ok: false, error: "This key is for a different product." };
    }
    const rec = {
      v: 1,
      key,
      instanceId: inst.id,
      instanceName: displayName(),
      activatedAt: nowIso(),
      lastValidatedAt: nowIso(),
      email: meta.customer_email || null,
      productId: meta.product_id != null ? meta.product_id : null,
      ...(meta.channel ? { channel: String(meta.channel) } : {}),   // which store sold a serial, for support
      ...bindsFor(key, inst.id),
      graceStartedAt: null,
      disabled: null,
    };
    if (!writeRec(rec)) {                                   // a license that cannot be saved would vanish at the next start: give the slot back
      try { await lsDeactivate(key, inst.id); } catch {}
      return { ok: false, error: SAVE_ERROR };
    }
    lic = rec;
    goLicensed();
    return { ok: true };
  }

  // USER deactivation: free the slot (best-effort offline), delete the file, back to trial.
  function deactivate() { return safely(async () => {
    let freed = false;
    if (lic && lic.key && lic.instanceId) {
      try { const r = await lsDeactivate(lic.key, lic.instanceId); freed = !r.transient && !!(r.data && r.data.deactivated); log("info", "deactivate " + maskKey(lic.key), { transient: r.transient, deactivated: r.data && r.data.deactivated }); } catch {}
    }
    try { store.remove(); } catch {}
    lic = null;
    setStatus("trial");
    return { ok: true, freed };   // freed:false = offline or refused: this computer may still hold a slot on the server
  }); }

  // A key found dead (refund, chargeback) is only RECORDED: the next start reads it. A running app is never touched (owner rule 2026-10-18).
  function markDead(reason) {
    if (lic.disabled) return;
    lic.disabled = { at: nowIso(), reason };
    persist();
    log("info", "key " + reason + ": the trial applies from the next start", { key: maskKey(lic.key) });
  }

  // Re-activate this machine (self-heal, takes a slot): success = licensed (a move up); key death is recorded; anything else changes nothing.
  async function selfHeal() {
    if (!lic || !lic.key) return null;
    const cur = lic;
    const r = await lsActivate(lic.key, displayName());
    log("info", "selfHeal " + maskKey(cur.key), { transient: r.transient, activated: r.data && r.data.activated });
    if (lic !== cur || r.transient) return r;   // the user activated or deactivated meanwhile, or offline: try again next cycle
    if (r.data && r.data.activated && r.data.instance && r.data.instance.id) {
      noteForeign(r.data.meta);
      const rec = { ...lic, instanceId: r.data.instance.id, instanceName: displayName(), lastValidatedAt: nowIso(), graceStartedAt: null, disabled: null };
      delete rec.hwBind;
      Object.assign(rec, bindsFor(rec.key, rec.instanceId));
      if (!writeRec(rec)) { try { await lsDeactivate(rec.key, rec.instanceId); } catch {} return r; }
      lic = rec;
      goLicensed();
      return r;
    }
    const dead = keyDeadReason(r.data);
    if (dead) markDead(dead);
    return r;
  }

  // ONE background pass; it only RECORDS facts or moves up. Licensed -> validate; grace -> try to heal. The trial (a kept license that ended)
  // never activates by itself: it would take the slot the user just freed for another computer. Activate in Settings does.
  async function runCheckNow() {
    if (!lic || !lic.key || status === "trial") return null;
    if (status === "grace") return selfHeal();
    const cur = lic;
    const r = await lsValidate(lic.key, lic.instanceId);
    log("info", "validate " + maskKey(cur.key), { transient: r.transient, valid: r.data && r.data.valid });
    if (lic !== cur || r.transient) return r;                   // the user activated or deactivated meanwhile; network error -> NO change
    if (r.data && r.data.valid) { noteForeign(r.data.meta); lic.lastValidatedAt = nowIso(); lic.disabled = null; persist(); return r; }
    const dead = keyDeadReason(r.data);
    if (dead) { markDead(dead); return r; }
    // Only a lost INSTANCE is ours to heal (a reset, a dashboard deactivate). Anything else is the provider's problem: change nothing.
    if (!/instance/i.test(String((r.data && r.data.error) || ""))) return r;
    return selfHeal();
  }
  function runCheck() { return queued(runCheckNow); }

  // Background loop: first pass 120 s after listen (never on the boot path), then every ~72 h +-15 min. Unref'd.
  function startBackground() {
    if (bgTimer) return;
    const schedule = (ms) => { bgTimer = setTimeout(tick, ms); if (bgTimer.unref) bgTimer.unref(); };
    const tick = async () => { try { await runCheck(); } catch {} const jitter = (Math.random() * 2 - 1) * 15 * 60 * 1000; schedule(72 * 60 * 60 * 1000 + jitter); };
    schedule(120000);
  }
  function stopBackground() { if (bgTimer) { clearTimeout(bgTimer); bgTimer = null; } }

  return {
    initLicense, getState, onChange, activate, deactivate,
    runCheck, selfHeal: () => queued(selfHeal), startBackground, stopBackground,
    // exposed for tests / diagnostics (never used to bypass anything):
    _computeBind: computeBind, _classify: classify,
  };
}
