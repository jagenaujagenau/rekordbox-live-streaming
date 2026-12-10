// Sets live in PouchDB (IndexedDB inside the app's webview): one document per set, tracklist embedded.
// Rust only detects plays; everything the user keeps is here.

export const IDLE_MS = 90 * 60 * 1000; // a set with no new track for this long closes itself

// rekordbox's timestamp format ("2026-12-10 14:27:35.143 +00:00"): sorts as text and compares with its history
export const rbTime = (d = new Date()) => d.toISOString().replace("T", " ").replace("Z", " +00:00");
export const parseTime = (s) => new Date(s.replace(" ", "T").replace(" ", ""));

export function defaultName(d = new Date()) {
  const day = d.toLocaleDateString([], { weekday: "long" });
  const date = d.toLocaleDateString([], { month: "short", day: "numeric" });
  const h = d.getHours();
  return `${day} ${h >= 17 || h < 5 ? "Night" : "Session"} · ${date}`;
}

// plays are kept oldest first
export const lastActivity = (set) => set.plays.at(-1)?.played_at ?? set.started_at;
export const isStale = (set, now = Date.now()) => now - parseTime(lastActivity(set)) > IDLE_MS;

export function summary(set, now = Date.now()) {
  const bpms = set.plays.map((p) => p.bpm).filter(Boolean);
  const end = set.ended_at ? parseTime(set.ended_at).getTime() : now;
  return {
    tracks: set.plays.length,
    ms: Math.max(0, end - parseTime(set.started_at)),
    bpm: bpms.length ? Math.round(bpms.reduce((a, b) => a + b, 0) / bpms.length) : 0,
  };
}

export const db = new window.PouchDB("liveset");

// One write at a time, so a set's revisions never conflict when plays arrive back to back.
// A conflict can still come from sync (the set changed on another device): merge tracklists and retry.
let queue = Promise.resolve();
function save(set) {
  const run = async () => {
    try {
      set._rev = (await db.put(set)).rev;
    } catch (e) {
      if (e.status !== 409) throw e;
      const theirs = await db.get(set._id);
      const known = new Set(set.plays.map((p) => p.rb_id));
      set.plays.push(...theirs.plays.filter((p) => !known.has(p.rb_id)));
      set.plays.sort((a, b) => (a.played_at < b.played_at ? -1 : 1));
      set.ended_at ??= theirs.ended_at;
      set._rev = (await db.put({ ...set, _rev: theirs._rev })).rev;
    }
    return set;
  };
  return (queue = queue.then(run, run));
}

/** All sets, newest first. Ids sort by start time. */
export async function listSets() {
  const { rows } = await db.allDocs({ include_docs: true, descending: true, startkey: "set:￿", endkey: "set:" });
  return rows.map((r) => r.doc);
}

export function startSet(name) {
  const started_at = rbTime();
  // ids sort by start time; the random tail keeps two sets started in the same millisecond (two Macs) apart
  const _id = `set:${started_at}:${crypto.randomUUID().slice(0, 8)}`;
  return save({ _id, name, started_at, ended_at: null, plays: [] });
}

export const saveSet = (set) => save(set);

export function endSet(set, at = rbTime()) {
  set.ended_at = at;
  return save(set);
}

// Plays come from two places: the deck watcher (rb_id "deck:…", as soon as a deck has played a while) and
// rekordbox's history (its own id, about a minute later). Same file starting within one track length = same play.
const isDeckPlay = (p) => p.rb_id.startsWith("deck:");
function samePlay(set, p) {
  const t = parseTime(p.played_at).getTime();
  const window = ((p.length || 300) + 120) * 1000;
  // plays saved before paths were stored match on title and artist instead
  const sameTrack = (q) => (q.path ? q.path === p.path : q.title === p.title && q.artist === p.artist);
  return set.plays.find((q) => q.rb_id === p.rb_id || (sameTrack(q) && Math.abs(parseTime(q.played_at) - t) < window));
}

/** Adds a play; null if the set already has it. A history play confirms (takes over) the matching deck play. */
export function addPlay(set, p) {
  const same = samePlay(set, p);
  if (same) {
    if (!isDeckPlay(same) || isDeckPlay(p)) return null;
    same.rb_id = p.rb_id; // keep the deck's start time: it's when the track really began
    return save(set);
  }
  const { rb_id, played_at, path, title, artist, album, label, genre, bpm, length, year, art, art_id } = p;
  set.plays.push({ rb_id, played_at, path, title, artist, album, label, genre, bpm, length, year, art, art_id });
  set.plays.sort((a, b) => (a.played_at < b.played_at ? -1 : 1));
  return save(set);
}

const stamp = (sec, long) => {
  const [h, m, s] = [Math.floor(sec / 3600), Math.floor((sec % 3600) / 60), Math.floor(sec % 60)];
  const two = (n) => String(n).padStart(2, "0");
  return long ? `${h}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
};
const offsetSec = (set, p) => Math.max(0, (parseTime(p.played_at) - parseTime(set.started_at)) / 1000);

/** Timestamped tracklist ("00:00 Artist - Title"), timed from the set's start, in the format Mixcloud and 1001Tracklists take. */
export function tracklist(set) {
  const long = set.plays.some((p) => offsetSec(set, p) >= 3600);
  return set.plays
    .map((p) => `${stamp(offsetSec(set, p), long)} ${p.artist || "Unknown Artist"} - ${p.title || "Untitled"}`)
    .join("\n");
}

const mostCommon = (values) => {
  const counts = new Map();
  for (const v of values) if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts].reduce((best, e) => (e[1] > (best?.[1] ?? 0) ? e : best), null)?.[0] ?? "";
};

/** Set stats for the recap card: summary plus top artist/genre, BPM range and the BPM curve over the set. */
export function recap(set, now = Date.now()) {
  const curve = set.plays.filter((p) => p.bpm).map((p) => ({ t: offsetSec(set, p), bpm: p.bpm }));
  const bpms = curve.map((c) => c.bpm);
  return {
    ...summary(set, now),
    artist: mostCommon(set.plays.map((p) => p.artist)),
    genre: mostCommon(set.plays.map((p) => p.genre)),
    bpmMin: bpms.length ? Math.round(Math.min(...bpms)) : 0,
    bpmMax: bpms.length ? Math.round(Math.max(...bpms)) : 0,
    curve,
  };
}
