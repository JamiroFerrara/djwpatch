// store-channel.js - WHICH STORE a copy came from, and its Buy / update links (docs/licensing.md 12).
// A partner build carries channel.json (written at pack time by build/edition.cjs). The FIRST build that runs on a
// computer stamps its channel into the data folder and no later build changes it, so an update from any store keeps
// the Buy link the user started with. The links themselves come from the site's stores.json (editable without a
// rebuild); the defaults below are the offline fallback.
import fs from "node:fs";
import path from "node:path";

export const STORE_DEFAULTS = {
  direct: { buy: "https://djwaveforms.com/#pricing", update: null },        // update null = latest.json's own url
  isotonik: { buy: "https://isotonikstudios.com/product/dj-waveforms-by-oleksiy-khmelov/", update: "https://isotonikstudios.com/product/dj-waveforms-by-oleksiy-khmelov/" },
};
const NAME_RE = /^[a-z0-9-]{1,32}$/;
const validName = (v) => typeof v === "string" && NAME_RE.test(v);
const httpsUrl = (v) => (typeof v === "string" && /^https:\/\/[^\s"'<>]+$/.test(v) ? v : null);

// The channel this build was packed with ("direct" when it carries no marker).
export function builtChannel(appDir) {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(appDir, "channel.json"), "utf8")).channel;
    return validName(c) ? c : "direct";
  } catch { return "direct"; }
}

// The stamped channel; the first call on a computer stamps `built`. read()/write() are the data-folder file.
export function resolveChannel(built, read, write) {
  let rec = null;
  try { rec = read(); } catch { rec = null; }
  if (rec && validName(rec.channel)) return rec.channel;
  try { write({ v: 1, channel: built, at: new Date().toISOString() }); } catch {}
  return built;
}

// { buy, update } for a channel: the site's stores.json entry, else the built-in one, else direct's. update null = use
// latest.json's url. A malformed URL from the site never replaces a working default.
export function linksFor(channel, stores) {
  const site = stores && typeof stores === "object" && stores[channel] && typeof stores[channel] === "object" ? stores[channel] : {};
  const base = STORE_DEFAULTS[channel] || STORE_DEFAULTS.direct;
  return { buy: httpsUrl(site.buy) || base.buy, update: httpsUrl(site.update) || base.update || null };
}
