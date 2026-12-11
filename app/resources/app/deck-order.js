// deck-order.js - pure: which Live audio track each DECK SLOT follows.
//
// A deck is a slot on screen (deck 1, deck 2, ...) and by default slot i follows the i-th AUDIO track of the set
// (MIDI and group tracks never take a slot). The user can point any deck at any audio track from the deck's
// right-click menu; the assignment is remembered as the ordered list of TRACK NAMES per slot and re-applied on
// every (re)scan and app start, so a template's channels stay where the user put them across restarts.
//
// Rules (each one a past confusion in the making):
//  - A track sits on AT MOST ONE deck: two decks on one Live channel would fight over its clips, so pointing
//    deck i at a track deck j holds is a SWAP - deck j takes deck i's old track and nothing goes empty.
//  - Slots are settled left to right: the saved name for slot i is looked for among the tracks NOT already
//    settled (slots >= i). A duplicate name therefore lands the first unsettled match, never a second copy.
//  - Two tracks of one NAME are told apart by their RANK among that name in Live order (`nth`, saved beside the names):
//    the slot takes the unsettled track of that rank, else the first unsettled one of the name. The name wins over the
//    rank, so a renamed or renumbered track still follows; two same-named tracks swapped in Live trade decks.
//  - A saved name that no longer exists (renamed/deleted track) is skipped; the natural Live order fills in.
//  - Within a session the decks stay on their tracks (anchorDecks); the saved names decide only at a set's first build.
//  - Nothing here touches Live: the caller builds decks from the returned order.

/**
 * @param {{idx:number,name:string}[]} audio  the set's audio tracks in Live order (idx = absolute track index)
 * @param {(string|null)[]} saved             saved track NAME per deck slot (holes = no preference)
 * @param {(number|null)[]} [nth]             per slot, the track's rank among the tracks of its name (nameRank)
 * @returns the same entries reordered for slots 0..n-1
 */
export function orderDecks(audio, saved, nth) {
  const out = (audio || []).slice();
  if (!Array.isArray(saved) || !saved.length) return out;
  const n = out.length;
  for (let i = 0; i < Math.min(saved.length, n); i++) {
    const want = saved[i];
    if (typeof want !== "string" || !want) continue;
    const rank = Array.isArray(nth) && Number.isInteger(nth[i]) ? nth[i] : -1;
    let j = -1;
    for (let k = i; k < n; k++) {
      if (out[k].name !== want) continue;
      if (j < 0) j = k;
      if (rank < 0 || nameRank(audio, out[k]) === rank) { j = k; break; }
    }
    if (j <= i) continue;                                   // missing, or already in place
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** A track's rank among the tracks of its NAME, in Live order (idx): the hint saved beside the name. */
export function nameRank(list, entry) {
  return entry ? (list || []).filter((u) => u && u.name === entry.name && u.idx < entry.idx).length : null;
}

/**
 * ANCHOR: a rebuild in the SAME set keeps every deck on the track it followed, so a track added in Live (Separate Stems, a
 * dragged-in project) never moves the decks after it. Tracks match by Live id. A unit that is new fills a deck whose track
 * left (a stem deck made or made plain changes that deck's unit), a stem deck split back into tracks keeps them right after it,
 * decks left without a track close up, and whatever is still new goes after the last deck.
 * @param {{id:*, members?:*[]}[]} units   the new units in Live order (members = a stem deck's track ids)
 * @param {({id:*, members?:*[]}|null)[]} prev  per slot, the unit before the rebuild
 * @returns the units ordered for slots 0..n-1, or null when none of them was on a deck (another set)
 */
export function anchorDecks(units, prev) {
  const list = units || [], byId = new Map(list.map((u) => [u.id, u]));
  if (!(prev || []).some((s) => s && byId.has(s.id))) return null;
  const HOLE = null, placed = new Set(), out = [];
  const put = (u) => { out.push(u); placed.add(u); };
  for (const s of prev) {
    const u = s ? byId.get(s.id) : null;
    if (u && !placed.has(u)) put(u); else out.push(HOLE);
    for (const m of (s && s.members) || []) { const v = m !== s.id ? byId.get(m) : null; if (v && !placed.has(v)) put(v); }
  }
  const fresh = list.filter((u) => !placed.has(u));
  for (let k = 0; k < out.length && fresh.length; k++) if (out[k] === HOLE) out[k] = fresh.shift();
  return [...out.filter((u) => u !== HOLE), ...fresh];
}

/**
 * Plan a user assignment "deck i follows track T" against the current per-slot track indices.
 * @param {(number|null)[]} slots  current absolute track index per deck slot
 * @param {number} i               the deck being changed
 * @param {number} trackIdx        the wanted absolute track index
 * @returns {{changed:boolean, i:number, j:number, slots:(number|null)[]}} j = the deck that held trackIdx (-1 = none;
 *          it takes deck i's old track), slots = the resulting per-slot indices
 */
export function planAssign(slots, i, trackIdx) {
  const cur = (slots || []).slice();
  if (!(i >= 0 && i < cur.length)) return { changed: false, i, j: -1, slots: cur };
  if (cur[i] === trackIdx) return { changed: false, i, j: -1, slots: cur };
  const j = cur.findIndex((t, k) => k !== i && t === trackIdx);
  const old = cur[i];
  cur[i] = trackIdx;
  if (j >= 0) cur[j] = old;
  return { changed: true, i, j, slots: cur };
}
