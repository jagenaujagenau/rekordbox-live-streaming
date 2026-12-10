// Runs src/sets.js against a real PouchDB (in-memory adapter). `pnpm test`
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const PouchDB = require("pouchdb-core").plugin(require("pouchdb-adapter-memory"));
globalThis.window = { PouchDB: PouchDB.defaults({ adapter: "memory" }) };
const S = await import("../src/sets.js");

assert.match(S.rbTime(new Date("2026-12-10T21:04:05.006Z")), /^2026-12-10 21:04:05\.006 \+00:00$/);
assert.equal(S.parseTime("2026-12-10 21:04:05.006 +00:00").toISOString(), "2026-12-10T21:04:05.006Z");

const a = await S.startSet("Warmup");
const play = (id, at, bpm) => ({ rb_id: id, played_at: at, title: id, artist: "X", bpm, length: 300, path: `/m/${id}.wav`, position: 12 });
const [p1, p2] = [play("h1", "2026-12-10 21:10:00.000 +00:00", 128), play("h2", "2026-12-10 21:05:00.000 +00:00", 130)];
await Promise.all([S.addPlay(a, p1), S.addPlay(a, p2)]); // back to back: must not conflict
assert.equal(S.addPlay(a, p1), null, "duplicate play ignored");
assert.deepEqual(a.plays.map((p) => p.rb_id), ["h2", "h1"], "kept oldest first");
assert.equal(a.plays[0].position, undefined, "only the tracklist fields are stored");
assert.equal(S.summary(a).bpm, 129);
assert.equal(S.lastActivity(a), "2026-12-10 21:10:00.000 +00:00");
assert.equal(S.isStale(a, Date.parse("2026-12-10T22:39:00Z")), false);
assert.equal(S.isStale(a, Date.parse("2026-12-10T22:41:00Z")), true, "90 min after the last track");

await S.endSet(a, S.lastActivity(a));
await new Promise((r) => setTimeout(r, 5));
const b = await S.startSet("Peak Time");
const sets = await S.listSets();
assert.deepEqual(sets.map((s) => s.name), ["Peak Time", "Warmup"], "newest first");
assert.equal(sets[1].ended_at, "2026-12-10 21:10:00.000 +00:00");
assert.equal(sets[1].plays.length, 2, "plays persisted");
assert.equal(sets.find((s) => !s.ended_at)._id, b._id, "one open set");
assert.match(S.defaultName(new Date(2026, 11, 10, 22)), /Night · Dec 10$/);
assert.match(S.defaultName(new Date(2026, 11, 10, 14)), /Session · Dec 10$/);
// a deck play shows up first; rekordbox's history row for the same play later merges into it
const c = await S.startSet("Merge");
const deck = { rb_id: "deck:/m/a.wav:1", played_at: "2026-12-10 22:00:00.000 +00:00", path: "/m/a.wav", title: "A", artist: "X", bpm: 130, length: 360 };
await S.addPlay(c, deck);
await S.addPlay(c, { ...deck, rb_id: "hist-1", played_at: "2026-12-10 22:01:05.000 +00:00" });
assert.deepEqual(c.plays.map((p) => [p.rb_id, p.played_at]), [["hist-1", "2026-12-10 22:00:00.000 +00:00"]], "merged, deck start kept");
assert.equal(S.addPlay(c, { ...deck, rb_id: "deck:/m/a.wav:2" }), null, "a later deck report of the same play is ignored");
await S.addPlay(c, { ...deck, rb_id: "hist-2", played_at: "2026-12-10 22:40:00.000 +00:00" });
assert.equal(c.plays.length, 2, "the same file played again later is a new play");
c.plays.push({ rb_id: "old", played_at: "2026-12-10 23:00:00.000 +00:00", title: "Old", artist: "Y", length: 300 }); // saved before paths
assert.equal(S.addPlay(c, { rb_id: "deck:/m/old.wav:3", played_at: "2026-12-10 23:00:40.000 +00:00", path: "/m/old.wav", title: "Old", artist: "Y", length: 300 }), null);
// sync conflict: another device added a track to the same set first; saving merges instead of failing
const d = await S.startSet("Synced");
const remote = await S.db.get(d._id);
remote.plays.push({ rb_id: "other-device", played_at: "2026-12-10 21:00:00.000 +00:00", title: "From the laptop" });
await S.db.put(remote);
await S.addPlay(d, play("local", "2026-12-10 21:02:00.000 +00:00", 128));
const merged = await S.db.get(d._id);
assert.deepEqual(merged.plays.map((p) => p.rb_id), ["other-device", "local"], "both devices' tracks kept, in time order");
assert.equal(d._rev, merged._rev, "local copy is current again");
const [x, y] = await Promise.all([S.startSet("Mac 1"), S.startSet("Mac 2")]);
assert.notEqual(x._id, y._id, "sets started at the same moment stay separate");
const tl = { started_at: "2026-12-10 21:00:00.000 +00:00", plays: [
  { played_at: "2026-12-10 20:59:50.000 +00:00", artist: "Joined", title: "Already Playing", bpm: 120, genre: "House" },
  { played_at: "2026-12-10 21:04:05.000 +00:00", artist: "B", title: "Two", bpm: 124, genre: "Techno" },
  { played_at: "2026-12-10 21:30:00.000 +00:00", title: "Three", bpm: 0, genre: "Techno" },
] };
assert.equal(S.tracklist(tl), "00:00 Joined - Already Playing\n04:05 B - Two\n30:00 Unknown Artist - Three", "clamped to the set start");
tl.plays.push({ played_at: "2026-12-10 22:02:03.000 +00:00", artist: "B", title: "Four", bpm: 130 });
assert.match(S.tracklist(tl), /^0:00:00 Joined.*\n1:02:03 B - Four$/s, "hours once the set passes one");
const r = S.recap(tl, Date.parse("2026-12-10T22:10:00Z"));
assert.deepEqual([r.tracks, r.artist, r.genre, r.bpmMin, r.bpmMax], [4, "B", "Techno", 120, 130]);
assert.deepEqual(r.curve.map((c) => c.t), [0, 245, 3723], "tracks without BPM leave no point");
assert.equal(S.recap({ started_at: tl.started_at, plays: [] }).artist, "");
console.log("sets.js: all checks passed");
