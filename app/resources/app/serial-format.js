// serial-format.js - pure STORE SERIALS format: DJW-XXXXX-XXXXX-XXXXX-XXXXX (Crockford base32, 19 random + 1 Luhn mod 32 check).
// The ONE home of the format: the app (license.js), the checker (license-server/worker.js) and the admin tool (tools/serials.mjs) all import it.
// docs/licensing.md 11.

export const SERIAL_PREFIX = "DJW";
export const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";   // Crockford base32: no I, L, O, U
const BODY_LEN = 19;                                         // 95 random bits
const CHARS = BODY_LEN + 1;

function luhnCheck(body) {
  let factor = 2, sum = 0;
  for (let i = body.length - 1; i >= 0; i--) {
    let a = factor * ALPHABET.indexOf(body[i]);
    factor = factor === 2 ? 1 : 2;
    a = Math.floor(a / 32) + (a % 32);
    sum += a;
  }
  return ALPHABET[(32 - (sum % 32)) % 32];
}

const group = (s) => SERIAL_PREFIX + "-" + s.match(/.{5}/g).join("-");

// Letters and digits only, full-width forms folded (NFKC). DJW may follow pasted words ("Serial: DJW-..."); an LS key is hex, so it never holds DJW.
const squash = (raw) => String(raw || "").normalize("NFKC").toUpperCase().replace(/[^0-9A-Z]/g, "");

// A key goes to the serial checker iff it holds DJW (so a mistyped serial gets a typo message, not "not found" from Lemon Squeezy).
export function looksLikeSerial(raw) {
  return squash(raw).includes(SERIAL_PREFIX);
}

// Forgiving read: any case, spaces or dashes; O->0, I/L->1 as Crockford reads them. { ok, canonical } or { ok:false, reason: "length" | "char" | "check" }.
export function parseSerial(raw) {
  // A properly grouped serial wins first: pasted words before it ("DJWaveforms serial DJW-...") can spell a valid-looking body by chance (1 in 32).
  const up = String(raw || "").normalize("NFKC").toUpperCase();
  for (const m of up.matchAll(/DJW[\s-]*([0-9A-Z]{5})[\s-]*([0-9A-Z]{5})[\s-]*([0-9A-Z]{5})[\s-]*([0-9A-Z]{5})(?![0-9A-Z])/g)) {
    const r = readBody(m.slice(1).join(""));
    if (r.ok) return r;
  }
  const all = squash(raw);
  let first = null;
  // Every DJW is a candidate (pasted words may hold one too, and so may a body); the first one that checks out wins.
  for (let at = all.indexOf(SERIAL_PREFIX); at >= 0; at = all.indexOf(SERIAL_PREFIX, at + 1)) {
    const r = readBody(all.slice(at + SERIAL_PREFIX.length, at + SERIAL_PREFIX.length + CHARS));
    if (r.ok) return r;
    first = first || r;
  }
  return first || { ok: false, reason: "prefix" };
}
function readBody(raw) {
  const s = raw.replace(/O/g, "0").replace(/[IL]/g, "1");
  if (s.length !== CHARS) return { ok: false, reason: "length" };
  for (const c of s) if (!ALPHABET.includes(c)) return { ok: false, reason: "char" };
  if (luhnCheck(s.slice(0, BODY_LEN)) !== s[BODY_LEN]) return { ok: false, reason: "check" };
  return { ok: true, canonical: group(s) };
}

// One new serial from the platform CSPRNG (Node and Workers both have globalThis.crypto). 256 % 32 === 0, so `& 31` is unbiased.
export function generateSerial(rand = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n))) {
  const bytes = rand(BODY_LEN);
  let body = "";
  for (let i = 0; i < BODY_LEN; i++) body += ALPHABET[bytes[i] & 31];
  return group(body + luhnCheck(body));
}

// What the checker stores: sha256 hex of the canonical serial. 95 random bits make it irreversible without a pepper.
export async function serialHash(canonical) {
  const d = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const serialTail = (canonical) => canonical.slice(-4);
