import { checkUrl, explain, loadPassword, loadSettings, savePassword, saveSettings, startSync, stopSync, testConnection } from "./sync.js";
import { coverUrl, storeCover } from "./covers.js";
import { addPlay, defaultName, endSet, isStale, lastActivity, listSets, parseTime, rbTime, recap, saveSet, startSet, summary, tracklist } from "./sets.js";
import { bpmSteps, recapImage, tiles } from "./recap.js";

const { invoke, convertFileSrc } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const win = window.__TAURI__.window.getCurrentWindow();

const $ = (id) => document.getElementById(id);

let set = null; // the running set (a PouchDB doc); null on the start screen
let plays = []; // the running set's tracks, newest first
let decks = null; // live decks from the deck watcher, newest-loaded first; null until it reports
let selected = null; // index into plays while browsing history; null = follow live
let heroKey = ""; // identity of what the player shows, so 1 Hz deck updates don't restart animations

const clock = (d) => d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const fmtLen = (s) => (s > 0 ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}` : "");
function fmtDuration(ms) {
  const m = Math.max(0, Math.floor(ms / 60000));
  return m >= 60 ? `${Math.floor(m / 60)} hr ${m % 60} min` : `${m} min`;
}
const bpmText = (b) => (Number.isInteger(b) ? String(b) : b.toFixed(1));

// Saved tracks show their cover from PouchDB (art_id), so it's the same on every Mac; live decks and
// tracks without a stored cover use the local file from Rust's art cache.
function coverStyle(p, el) {
  const local = p?.art ? `url("${convertFileSrc(p.art)}")` : "";
  el.dataset.cover = p?.art_id ?? p?.art ?? "";
  el.classList.toggle("generated", !p?.art && !p?.art_id);
  el.style.backgroundImage = p?.art_id ? "" : local;
  if (!p?.art_id) return;
  coverUrl(p.art_id).then((url) => {
    if (el.dataset.cover !== p.art_id) return; // element shows another track by now
    el.style.backgroundImage = url ? `url("${url}")` : local;
    el.classList.toggle("generated", !url && !local);
  });
}

// One-time per set: store covers of tracks saved before covers were synced.
async function backfillCovers(sets) {
  for (const s of sets) {
    let changed = false;
    for (const p of s.plays) {
      if (p.art && !p.art_id && (p.art_id = await storeCover(p.art))) changed = true;
    }
    if (changed) await saveSet(s).catch((e) => console.error("cover backfill", e));
  }
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

/** What the player shows, in priority order. */
function heroState() {
  if (!set) return { kind: "empty" };
  if (selected !== null) return { kind: "past", p: plays[selected] };
  // in a blend the outgoing track is the one nearer its end; load order is unreliable when the app starts mid-mix
  const live = (decks ?? []).filter((d) => d.playing).sort((a, b) => a.length - a.position - (b.length - b.position));
  if (live.length >= 2) return { kind: "mix", outgoing: live[0], incoming: live[1] };
  if (live.length === 1) return { kind: "deck", p: live[0] };
  if (plays[0]) return { kind: decks ? "idle" : "live", p: plays[0] };
  return { kind: "empty" };
}
const idOf = (p) => p?.path ?? p?.rb_id ?? "";

// progress bar: { root, fill, elapsed, remaining } refs, updated in place so the width transition stays smooth
function setProgress(r, p) {
  const on = p.position != null && p.length > 0;
  r.root.hidden = !on;
  if (!on) return;
  r.fill.style.width = `${Math.min(100, (p.position / p.length) * 100)}%`;
  r.elapsed.textContent = fmtLen(p.position) || "0:00";
  r.remaining.textContent = `-${fmtLen(Math.max(0, p.length - p.position)) || "0:00"}`;
}
const heroProgress = () => ({ root: $("progress"), fill: $("fill"), elapsed: $("elapsed"), remaining: $("remaining") });

function setBackdrop(...covers) {
  const backdrop = document.querySelector(".backdrop");
  const [a, b] = backdrop.querySelectorAll(".layer");
  backdrop.classList.toggle("mixing", covers.length === 2);
  if (covers.length === 2) {
    coverStyle(covers[0], a);
    coverStyle(covers[1], b);
    return;
  }
  const [front, back] = a.classList.contains("on") ? [b, a] : [a, b];
  coverStyle(covers[0], front);
  front.classList.add("on");
  back.classList.remove("on");
}

// ---- live deck cards: rekordbox's own waveform (PWV5, 150 entries/s) and beat grid ----
// Per-frame work is kept to compositor-only changes (transform, opacity) plus one canvas path per deck.
const WF_RATE = 150;
const ZOOM_SECONDS = 8; // visible span of the scrolling waveform, playhead in the middle
const STEP = 4; // px between envelope points
const waves = new Map(); // path -> Promise<{ h: Float32Array, beats: number[], down: Uint8Array } | null>

function loadWave(path) {
  if (!waves.has(path)) waves.set(path, invoke("waveform", { path }).then(decodeWave, () => null));
  return waves.get(path);
}
function decodeWave({ color, beats }) {
  const h = new Float32Array(color.length);
  color.forEach((v, i) => (h[i] = ((v >> 2) & 31) / 31)); // height bits; rekordbox's colors aren't used
  return { h, beats: beats.map(([, ms]) => ms / 1000), down: Uint8Array.from(beats, ([b]) => +(b === 1)) };
}

// canvas backing size follows layout without reading layout every frame
const sized = new ResizeObserver((entries) => {
  for (const { target: c, contentRect: r } of entries) {
    const dpr = devicePixelRatio || 1;
    Object.assign(c, { width: Math.round(r.width * dpr), height: Math.round(r.height * dpr) });
    c.cssW = r.width;
    c.cssH = r.height;
    c.paint = null; // gradients belong to the old size
  }
});

function deckCard(p) {
  const card = el("div", "deck drop");
  card.addEventListener("animationend", (e) => e.target === card && card.classList.remove("drop"));

  const disc = el("div", "disc"), vinyl = el("div", "vinyl"), label = el("div", "label");
  coverStyle(p, label);
  vinyl.append(label);
  disc.append(vinyl);

  const glow = el("div", "glow");
  const cover = el("div", "cover");
  coverStyle(p, cover);
  const prog = el("div", "progress");
  const bar = el("div", "bar"), fill = el("div", "fill");
  bar.append(fill);
  const times = el("div", "times");
  const elapsed = el("span"), remaining = el("span");
  times.append(elapsed, el("span", "bpm", p.bpm ? `${bpmText(p.bpm)} BPM` : ""), remaining);
  prog.append(bar, times);
  const strip = el("div", "strip glass");
  const wave = el("canvas", "wave");
  sized.observe(wave);
  strip.append(wave, el("p", "role"), el("h2", "title", p.title || "Untitled"), el("p", "artist", p.artist || "Unknown Artist"), prog);

  const sleeve = el("div", "sleeve");
  sleeve.append(glow, disc, cover, strip);
  card.append(sleeve);
  card.deck = { card, sleeve, glow, vinyl, path: p.path, length: p.length, wave, fill, elapsed, remaining, sec: -1, data: null };
  loadWave(p.path).then((w) => (card.deck.data = w));
  return card;
}

// Transition moment: cards that stay glide to their new place (FLIP), a finished track's card slides away
// where it stood, and when a mix ends the remaining record takes the spotlight with a flare across its waveform.
function handOff(box, first, next, gone, mixEnded) {
  const origin = box.getBoundingClientRect();
  for (const card of next) {
    const a = first.get(card);
    if (!a) continue;
    const b = card.getBoundingClientRect();
    const dx = a.left + a.width / 2 - (b.left + b.width / 2), dy = a.bottom - b.bottom, k = a.width / b.width;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1 && Math.abs(k - 1) < 0.01) continue;
    card.style.transition = "none";
    card.style.transform = `translate(${dx}px, ${dy}px) scale(${k}) rotate(var(--tilt))`;
    void card.offsetWidth;
    card.style.transition = card.style.transform = "";
  }
  for (const card of gone) {
    const a = first.get(card);
    Object.assign(card.style, { left: `${a.left - origin.left}px`, top: `${a.top - origin.top}px`, width: `${a.width}px` });
    card.classList.remove("spinning", "drop"); // the record slides back into its sleeve as it leaves
    card.classList.add("leaving");
    card.addEventListener("animationend", (e) => e.target === card && card.remove());
    setTimeout(() => card.remove(), 1500); // animations don't run while the window is hidden
    box.append(card);
  }
  if (mixEnded && gone.length && next[0]) {
    const star = next[0];
    star.classList.remove("spotlight");
    void star.offsetWidth;
    star.classList.add("spotlight");
    setTimeout(() => star.classList.remove("spotlight"), 1600);
  }
}

function placeCard(card, role, tilt) {
  card.querySelector(".role").textContent = role;
  card.style.setProperty("--tilt", `${tilt}deg`);
}

// Positions arrive about once a second in ~1 s steps; glide toward the prediction so the waveform scrolls smoothly.
const motion = new Map(); // path -> { sample, sampleAt, playing, disp }
function trackMotion(list) {
  const now = performance.now();
  for (const d of list ?? []) {
    const m = motion.get(d.path) ?? { disp: d.position };
    Object.assign(m, { sample: d.position, sampleAt: now, playing: d.playing });
    motion.set(d.path, m);
  }
}
function smoothedPosition(m, now, dt) {
  const predicted = m.sample + (m.playing ? (now - m.sampleAt) / 1000 : 0);
  if (m.playing) m.disp += dt;
  m.disp += (predicted - m.disp) * 0.06;
  if (Math.abs(predicted - m.disp) > 3) m.disp = predicted; // seek or hot cue: jump
  return m.disp;
}

// decaying flash since the last beat at `pos`, brighter on downbeats (binary search over beat times)
function beatPulse({ beats, down }, pos) {
  let lo = 0, hi = beats.length - 1, last = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (beats[m] <= pos) (last = m), (lo = m + 1);
    else hi = m - 1;
  }
  return last < 0 ? 0 : Math.exp(-(pos - beats[last]) * 7) * (down[last] ? 1 : 0.45);
}

// Tallest waveform entry per `bd` seconds of the track, lightly smoothed; computed once per track and size.
function envelope(data, bd) {
  const key = bd.toFixed(5);
  if (data.envKey === key) return data.env;
  const per = bd * WF_RATE, n = Math.ceil(data.h.length / per);
  const raw = new Float32Array(n), env = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    let m = 0;
    for (let i = Math.floor(k * per), end = Math.min(data.h.length, Math.floor((k + 1) * per)); i < end; i++) if (data.h[i] > m) m = data.h[i];
    raw[k] = m;
  }
  for (let k = 0; k < n; k++) env[k] = raw[k] * 0.5 + ((raw[k - 1] ?? raw[k]) + (raw[k + 1] ?? raw[k])) * 0.25;
  return Object.assign(data, { env, envKey: key }).env;
}

// One smooth, mirrored envelope around the playhead: played side dim, upcoming side bright.
function drawWave(c, data, pos) {
  const w = c.cssW, H = c.cssH;
  if (!w) return;
  const ctx = c.getContext("2d");
  const dpr = c.width / w;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, H);
  if (!c.paint) {
    const fill = ctx.createLinearGradient(0, 0, 0, H);
    fill.addColorStop(0, "rgb(255 255 255 / 0.15)");
    fill.addColorStop(0.5, "rgb(255 255 255 / 0.95)");
    fill.addColorStop(1, "rgb(255 255 255 / 0.15)");
    c.paint = fill;
  }
  const mid = H / 2, amp = mid - 3, spp = ZOOM_SECONDS / w;
  // The envelope is bucketed on the track's timeline, not the screen, so the shape slides rigidly
  // instead of re-bucketing (and flickering) every frame. Cached per bucket size (i.e. per width).
  const bd = STEP * spp; // seconds per envelope point
  const env = envelope(data, bd);
  const xOf = (k) => w / 2 + ((k + 0.5) * bd - pos) / spp;
  const k0 = Math.max(0, Math.floor((pos - ZOOM_SECONDS / 2) / bd) - 1);
  const k1 = Math.min(env.length - 1, Math.ceil((pos + ZOOM_SECONDS / 2) / bd) + 1);
  if (k1 <= k0) return;

  ctx.beginPath();
  ctx.moveTo(xOf(k0), mid - env[k0] * amp);
  for (let k = k0 + 1; k <= k1; k++) {
    const xm = (xOf(k - 1) + xOf(k)) / 2;
    ctx.quadraticCurveTo(xOf(k - 1), mid - env[k - 1] * amp, xm, mid - ((env[k - 1] + env[k]) / 2) * amp);
  }
  ctx.lineTo(xOf(k1), mid - env[k1] * amp);
  ctx.lineTo(xOf(k1), mid + env[k1] * amp);
  for (let k = k1; k > k0; k--) {
    const xm = (xOf(k - 1) + xOf(k)) / 2;
    ctx.quadraticCurveTo(xOf(k), mid + env[k] * amp, xm, mid + ((env[k - 1] + env[k]) / 2) * amp);
  }
  ctx.lineTo(xOf(k0), mid + env[k0] * amp);
  ctx.closePath();
  ctx.fillStyle = c.paint;
  // played half dim, upcoming half bright: same path, two clipped fills
  for (const [x0, alpha] of [[0, 0.35], [w / 2, 1]]) {
    ctx.save();
    const clip = new Path2D();
    clip.rect(x0, 0, w / 2, H);
    ctx.clip(clip);
    ctx.globalAlpha = alpha;
    ctx.fill();
    ctx.restore();
  }

  // downbeats as small dots on the baseline
  ctx.fillStyle = "rgb(255 255 255 / 0.55)";
  ctx.beginPath();
  for (let b = 0; b < data.beats.length; b++) {
    if (!data.down[b]) continue;
    const x = w / 2 + (data.beats[b] - pos) / spp;
    if (x >= 0 && x <= w) ctx.rect(Math.round(x) - 1, H - 4, 2, 2);
  }
  ctx.fill();

  // playhead
  ctx.fillStyle = "rgb(255 255 255 / 0.18)";
  ctx.fillRect(w / 2 - 3, 0, 6, H);
  ctx.fillStyle = "#fff";
  ctx.fillRect(w / 2 - 0.75, 0, 1.5, H);
}

function drawDeck(deck, pos, playing) {
  if (deck.data) drawWave(deck.wave, deck.data, pos);
  // compositor-only updates: no layout, no repaint
  const p = playing && deck.data ? beatPulse(deck.data, pos) : 0;
  deck.sleeve.style.transform = `translate3d(0, ${(-5 * p).toFixed(2)}px, 0) scale(${(1 + 0.015 * p).toFixed(4)})`;
  deck.glow.style.opacity = p.toFixed(3);
  deck.vinyl.style.transform = `rotate(${((pos * 200) % 360).toFixed(1)}deg)`; // 33⅓ rpm
  deck.fill.style.transform = `scaleX(${deck.length > 0 ? Math.min(1, pos / deck.length).toFixed(4) : 0})`;
  deck.card.classList.toggle("spinning", playing);
  const sec = Math.floor(pos);
  if (sec !== deck.sec) {
    deck.sec = sec;
    deck.elapsed.textContent = fmtLen(pos) || "0:00";
    deck.remaining.textContent = `-${fmtLen(Math.max(0, deck.length - pos)) || "0:00"}`;
  }
}

let rafId = 0, lastFrame = 0;
function frame(now) {
  const dt = lastFrame ? Math.min(0.1, (now - lastFrame) / 1000) : 0;
  lastFrame = now;
  let anyPlaying = false;
  for (const card of $("mix-decks").children) {
    const m = motion.get(card.deck.path);
    if (!m) continue;
    anyPlaying ||= m.playing;
    drawDeck(card.deck, Math.min(card.deck.length, Math.max(0, smoothedPosition(m, now, dt))), m.playing);
  }
  // nothing moving: stop until the next deck update restarts the loop
  rafId = anyPlaying ? requestAnimationFrame(frame) : 0;
  if (!rafId) lastFrame = 0;
}
function animateDecks(on) {
  if (on && !rafId) rafId = requestAnimationFrame(frame);
  if (!on && rafId) (cancelAnimationFrame(rafId), (rafId = 0), (lastFrame = 0));
}

function renderHero() {
  const s = heroState();
  const hero = $("hero");
  // live decks render as cards: one when a deck plays, two (tilted toward each other) while mixing
  const cards =
    s.kind === "mix" ? [[s.outgoing, "Outgoing", -4], [s.incoming, "Incoming", 4]] : s.kind === "deck" ? [[s.p, "Now Playing", 0]] : null;
  const key = cards ? `cards:${cards.map(([p]) => idOf(p)).join(":")}` : `${s.kind}:${idOf(s.p)}`;
  const changed = key !== heroKey;
  heroKey = key;

  for (const k of ["empty", "browsing", "carded", "mixing", "idle"]) hero.classList.remove(k);
  hero.classList.add({ empty: "empty", past: "browsing", idle: "idle" }[s.kind] ?? (cards ? "carded" : "live"));
  hero.classList.toggle("mixing", s.kind === "mix");

  if (cards) {
    if (changed) {
      // keep cards that are still on screen so only the new record drops in
      const box = $("mix-decks");
      const before = [...box.children].filter((c) => !c.classList.contains("leaving"));
      const kept = new Map(before.map((c) => [c.deck.path, c]));
      const first = new Map(before.map((c) => [c, c.getBoundingClientRect()]));
      const next = cards.map(([p, role, tilt]) => {
        const card = kept.get(p.path) ?? deckCard(p);
        placeCard(card, role, tilt);
        return card;
      });
      const gone = before.filter((c) => !next.includes(c));
      box.replaceChildren(...next);
      box.classList.toggle("solo", next.length === 1);
      handOff(box, first, next, gone, s.kind === "deck");
      setBackdrop(...cards.map(([p]) => p));
    }
  } else if (s.p) {
    const p = s.p;
    if (changed) {
      coverStyle(p, $("cover"));
      setBackdrop(p);
      $("title").textContent = p.title || "Untitled";
      $("artist").textContent = p.artist || "Unknown Artist";
      $("details").textContent = [p.bpm ? `${bpmText(p.bpm)} BPM` : "", fmtLen(p.length)].filter(Boolean).join(" · ");
      $("meta").textContent = [p.album, p.label, p.year || ""].filter(Boolean).join(" · ");
    }
    $("eyebrow").textContent =
      s.kind === "past" ? `Played at ${clock(parseTime(p.played_at))}` : s.kind === "idle" ? "Last Played" : "Now Playing";
    setProgress(heroProgress(), s.kind === "live" ? p : {});
  }

  animateDecks(!!cards);
  if (changed && !cards && s.kind !== "empty") {
    hero.classList.remove("enter");
    void hero.offsetWidth; // restart the entrance animation
    hero.classList.add("enter");
  }
}

// Tracklist rows grouped by day; `onSelect` makes rows clickable, `selected` highlights one.
function renderTracks(list, tracks, { selected = null, onSelect = null, animateFirst = false } = {}) {
  list.replaceChildren();
  let day = "";
  tracks.forEach((p, i) => {
    const t = parseTime(p.played_at);
    if (t.toDateString() !== day) {
      day = t.toDateString();
      const today = new Date().toDateString() === day;
      list.append(el("li", "day", today ? "Today" : t.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" })));
    }
    const li = el("li", "row" + (i === selected ? " selected" : "") + (i === 0 && animateFirst ? " enter" : ""));
    if (onSelect) {
      li.tabIndex = 0;
      li.setAttribute("role", "button");
      li.onclick = () => onSelect(i);
      li.onkeydown = (e) => {
        if (e.key === "Enter" || e.key === " ") (e.preventDefault(), onSelect(i));
      };
    } else li.classList.add("static");
    const thumb = el("div", "thumb");
    coverStyle(p, thumb);
    const text = el("div", "text");
    const sub = [p.artist || "Unknown Artist", p.bpm ? `${Math.round(p.bpm)} BPM` : ""].filter(Boolean).join(" · ");
    text.append(el("span", "t", p.title || "Untitled"), el("span", "a", sub));
    const time = el("time", null, clock(t));
    time.dateTime = t.toISOString();
    li.append(thumb, text, time);
    list.append(li);
  });
}
const renderList = (animateFirst) => renderTracks($("list"), plays, { selected, onSelect: select, animateFirst });

const statsText = ({ tracks, ms, bpm }) =>
  [`${tracks} ${tracks === 1 ? "track" : "tracks"}`, fmtDuration(ms), bpm ? `${bpm} BPM avg` : ""].filter(Boolean).join(" · ");

function renderSummary() {
  if (!set) return;
  $("summary").textContent = set.plays.length ? statsText(summary(set)) : "Waiting for the first track";
}

function select(i) {
  selected = i === selected ? null : i; // clicking the open row again returns to live
  renderHero();
  renderList(false);
  $("list").querySelectorAll(".row")[i]?.focus(); // rows were rebuilt; keep keyboard position
}

// ---- sets: start screen, running set, end-of-set sheet ----
const failed = (what) => (e) => {
  console.error(e);
  $("status").classList.add("error");
  $("status").lastElementChild.textContent = `Couldn't ${what}`;
};

// `playing`: [file path, deck start] for tracks already playing when the set starts, so they join it
function enterSet(s, playing = null) {
  set = s;
  plays = [...set.plays].reverse();
  selected = null;
  heroKey = "";
  $("set-title").textContent = set.name;
  document.body.classList.add("in-set");
  follow(playing);
  renderHero();
  renderList(false);
  renderSummary();
}

// decks already playing join the set when it starts; 10 s of slack covers the position estimate
const playingDecks = () =>
  (decks ?? []).filter((d) => d.playing).map((d) => [d.path, rbTime(new Date(Date.now() - (d.position + 10) * 1000))]);

// A deck that keeps playing this long joins the set right away; rekordbox's history confirms it a bit later.
const HEARD_MS = 30 * 1000;
const playingSince = new Map(); // deck file path -> wall-clock ms it was first seen playing
function addHeardDecks() {
  const now = Date.now();
  const live = new Set();
  for (const d of decks ?? []) {
    if (!d.playing) continue;
    live.add(d.path);
    if (!playingSince.has(d.path)) playingSince.set(d.path, now);
    const since = playingSince.get(d.path);
    if (set && now - since >= HEARD_MS) {
      const { path, title, artist, bpm, length, art } = d;
      savePlay({ rb_id: `deck:${path}:${since}`, played_at: rbTime(new Date(since)), path, title, artist, bpm, length, art });
    }
  }
  for (const path of playingSince.keys()) if (!live.has(path)) playingSince.delete(path);
}

async function savePlay(p) {
  if (!set) return;
  if (p.art && !p.art_id) p.art_id = await storeCover(p.art); // cached per file, so repeat calls are free
  if (!set) return;
  const before = set.plays.length;
  const saved = await addPlay(set, p)?.catch(failed("save the track"));
  if (!saved) return;
  const grew = set.plays.length > before; // a history play confirming a deck play changes nothing visible
  if (!grew) return;
  plays = [...set.plays].reverse();
  if (selected !== null) selected++; // keep the open row pointing at the same play
  renderHero();
  renderList(true);
  renderSummary();
}

// Rust reports plays logged since the set started, or nothing outside a set
const follow = (playing = null) => invoke("follow_history", { since: set?.started_at ?? null, playing });

async function leaveSet(at) {
  const ended = set;
  set = null;
  plays = [];
  follow(); // stops recording
  animateDecks(false);
  if (document.body.classList.contains("stream")) await win.setFullscreen(false);
  await endSet(ended, at).catch(failed("save the set"));
  await showStart();
  openSheet(ended, "Set complete");
}

async function showStart(sets) {
  sets ??= await listSets().catch((e) => (failed("load your sets")(e), []));
  document.body.classList.remove("in-set");
  const open = sets.find((s) => !s.ended_at);
  $("resume").hidden = !open;
  if (open) {
    $("resume-name").textContent = open.name;
    $("resume-meta").textContent = `Started ${clock(parseTime(open.started_at))} · ${statsText(summary(open))}`;
    $("resume-btn").onclick = () => enterSet(open);
  }
  const past = sets.filter((s) => s.ended_at);
  $("past").hidden = !past.length;
  const list = $("past-list");
  list.replaceChildren(...past.map((s) => {
    const li = el("li", "row");
    li.tabIndex = 0;
    li.setAttribute("role", "button");
    li.onclick = () => openSheet(s);
    li.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") (e.preventDefault(), openSheet(s));
    };
    const thumb = el("div", "thumb");
    coverStyle(s.plays[0], thumb);
    const text = el("div", "text");
    text.append(el("span", "t", s.name), el("span", "a", statsText(summary(s))));
    const t = parseTime(s.started_at);
    li.append(thumb, text, el("time", null, t.toLocaleDateString([], { month: "short", day: "numeric" })));
    return li;
  }));
  $("empty-hint").hidden = sets.length > 0;
  // the most recent set's last cover tints the start screen
  setBackdrop(sets.find((s) => s.plays.length)?.plays.at(-1) ?? null);
}

// ---- New Set modal ----
async function openNewSet() {
  const open = (await listSets().catch(() => [])).find((s) => !s.ended_at);
  $("new-set-note").textContent = open ? `Starting this ends “${open.name}”.` : "";
  const input = $("set-name");
  input.value = defaultName();
  $("new-set-sheet").hidden = false;
  input.focus();
  input.select();
}
const closeNewSet = () => ($("new-set-sheet").hidden = true);

function openSheet(s, kicker = "") {
  $("sheet-kicker").textContent = kicker;
  $("sheet-kicker").hidden = !kicker;
  $("sheet-name").textContent = s.name;
  const t = parseTime(s.started_at);
  $("sheet-meta").textContent = `${t.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" })} · ${statsText(summary(s))}`;
  renderTracks($("sheet-list"), [...s.plays].reverse());
  if (!s.plays.length) $("sheet-list").append(el("li", "day", "No tracks were logged in this set."));
  renderRecap(s);
  $("sheet").hidden = false;
  $("sheet-done").focus();
}

function renderRecap(s) {
  const has = s.plays.length > 0;
  $("recap").hidden = $("recap-foot").hidden = !has;
  $("recap-note").textContent = "";
  if (!has) return;
  const r = recap(s);
  $("recap-covers").replaceChildren(...s.plays.slice(0, 8).map((p, i) => {
    const c = el("div", "thumb");
    c.style.setProperty("--i", i);
    coverStyle(p, c);
    return c;
  }));
  const pts = bpmSteps(r, 480, 56).map(([x, y]) => [x, y + 4]);
  const line = pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join("");
  $("recap-curve").querySelector(".line").setAttribute("d", line);
  $("recap-curve").querySelector(".area").setAttribute("d", pts.length ? `${line}L${pts.at(-1)[0]},64L${pts[0][0]},64Z` : "");
  $("recap-tiles").replaceChildren(...tiles(r).map(([value, label]) => {
    const d = el("div");
    d.append(el("dd", null, value), el("dt", null, label));
    return d;
  }));
  const note = (text, ok = true) => {
    $("recap-note").textContent = text;
    $("recap-note").classList.toggle("ok", ok);
    $("recap-note").classList.toggle("error", !ok);
  };
  const save = (name, bytes) => invoke("save_export", bytes, { headers: { name: encodeURIComponent(name) } });
  $("copy-tracklist").onclick = async () => {
    await invoke("copy_text", { text: tracklist(s) }).then(() => note("Tracklist copied"), (e) => note(String(e), false));
  };
  $("save-recap").onclick = async () => {
    $("save-recap").disabled = true;
    try {
      await save(`${s.name}.png`, new Uint8Array(await (await recapImage(s)).arrayBuffer()));
      note("Saved to Downloads");
    } catch (e) {
      console.error(e);
      note("Couldn't save the image", false);
    } finally {
      $("save-recap").disabled = false;
    }
  };
}
const closeSheet = () => ($("sheet").hidden = true);

// two-step End Set: the first click arms it (it turns red and asks "Are you sure?") for a few seconds
let endArmed = 0;
function disarmEnd() {
  clearTimeout(endArmed);
  endArmed = 0;
  $("end-btn").parentElement.classList.remove("armed");
}
function onEndClick() {
  if (endArmed) {
    disarmEnd();
    leaveSet();
    return;
  }
  $("end-btn").parentElement.classList.add("armed");
  endArmed = setTimeout(disarmEnd, 5000);
}

// ---- settings: CouchDB sync ----
let syncSettings = null;

let lastSyncStatus = { state: "off" };
function showSyncStatus(status) {
  if (status.state !== "testing") lastSyncStatus = status;
  const { state, at, error } = status;
  document.body.dataset.sync = state;
  const text = {
    off: "Sync is off",
    testing: "Testing…",
    syncing: "Syncing…",
    synced: `Synced at ${clock(at ?? new Date())}`,
    offline: "Can't reach the server. Retrying…",
    error: explain(error),
  }[state];
  $("sync-status").lastElementChild.textContent = text;
}

async function applySync() {
  stopSync();
  if (!syncSettings.enabled || !syncSettings.url) return showSyncStatus({ state: "off" });
  const password = await loadPassword(syncSettings).catch(() => null);
  // sets pulled from another Mac show up on the start screen right away
  startSync(syncSettings, password, { onStatus: showSyncStatus, onPulled: () => !set && showStart() });
}

const settingsForm = () => ({
  ...syncSettings,
  enabled: $("sync-enabled").checked,
  url: $("sync-url").value.trim(),
  username: $("sync-user").value.trim(),
});
function settingsNote(text = "", kind = "warning") {
  $("sync-note").textContent = text;
  $("sync-note").className = `note ${kind}`;
}

async function openSettings() {
  const s = syncSettings;
  $("sync-enabled").checked = s.enabled;
  $("sync-url").value = s.url;
  $("sync-user").value = s.username;
  $("sync-pass").value = "";
  $("sync-pass").placeholder = (await loadPassword(s).catch(() => null)) ? "Saved in Keychain" : "";
  settingsNote(s.url ? checkUrl(s.url).warning : "");
  showSyncStatus(lastSyncStatus);
  $("settings").hidden = false;
  $("sync-url").focus();
}
const closeSettings = () => ($("settings").hidden = true);

async function testSettings() {
  const s = settingsForm();
  const { error } = checkUrl(s.url);
  if (error) return settingsNote(error, "error");
  showSyncStatus({ state: "testing" });
  const password = $("sync-pass").value || (await loadPassword(s).catch(() => null));
  testConnection(s, password).then(
    (info) => {
      document.body.dataset.sync = "synced";
      $("sync-status").lastElementChild.textContent = `Connected · ${info.doc_count} ${info.doc_count === 1 ? "document" : "documents"} on the server`;
    },
    (e) => showSyncStatus({ state: "error", error: e }),
  );
}

// Saves the address first and the password second, so a Keychain problem can't lose the rest;
// the sheet stays open to show the result and the live sync status.
async function submitSettings(e) {
  e.preventDefault();
  const s = settingsForm();
  if (s.enabled || s.url) {
    const { error } = checkUrl(s.url);
    if (error) return settingsNote(error, "error");
  }
  try {
    syncSettings = await saveSettings(s);
  } catch (err) {
    console.error(err);
    return settingsNote(`Couldn't save the settings (${err.message ?? err})`, "error");
  }
  const password = $("sync-pass").value;
  if (password) {
    try {
      await savePassword(s, password);
    } catch (err) {
      console.error(err);
      return settingsNote(`Saved, but the Keychain refused the password: ${err}`, "error");
    }
    $("sync-pass").value = "";
    $("sync-pass").placeholder = "Saved in Keychain";
  }
  settingsNote(s.enabled ? "Saved. Syncing starts now." : "Saved. Sync is off.", "ok");
  applySync();
}

// Fullscreen is stream mode, so the green button works too.
function setStreamClass(on) {
  if (on && selected !== null) select(selected);
  document.body.classList.toggle("stream", on);
}
async function toggleStream() {
  const on = !(await win.isFullscreen());
  setStreamClass(on);
  await win.setFullscreen(on);
}
// isFullscreen() still reports the old state while the macOS animation runs, so check once resizing settles.
let resizeTimer;
const syncStream = () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(async () => setStreamClass(await win.isFullscreen()), 400);
};

window.addEventListener("DOMContentLoaded", async () => {
  // a set left open and idle too long (app quit mid-set, forgotten) closes at its last track
  const sets = await listSets().catch((e) => (failed("load your sets")(e), []));
  for (const s of sets.filter((s) => !s.ended_at && isStale(s))) await endSet(s, lastActivity(s)).catch(failed("save the set"));
  decks = await invoke("current_decks").catch(() => null);
  trackMotion(decks);
  await showStart(sets);
  backfillCovers(sets);

  $("new-set").onsubmit = async (e) => {
    e.preventDefault();
    const name = $("set-name").value.trim() || defaultName();
    const open = (await listSets()).find((s) => !s.ended_at);
    if (open) await endSet(open).catch(failed("save the set")); // one running set at a time
    const playing = playingDecks();
    startSet(name).then((s) => (closeNewSet(), enterSet(s, playing)), failed("start the set"));
  };
  $("new-set-btn").onclick = openNewSet;
  $("new-set-cancel").onclick = closeNewSet;
  $("new-set-sheet").onclick = (e) => {
    if (e.target === $("new-set-sheet")) closeNewSet();
  };
  $("end-btn").onclick = onEndClick;
  syncSettings = await loadSettings();
  applySync();
  for (const b of document.querySelectorAll(".settings-btn")) b.onclick = openSettings;
  $("settings-form").onsubmit = submitSettings;
  $("settings-cancel").onclick = closeSettings;
  $("sync-test").onclick = testSettings;
  $("sync-url").oninput = () => settingsNote(checkUrl($("sync-url").value.trim()).warning);
  // on-handlers must not return false: that cancels the click (it blocked Save and the switch)
  $("settings").onclick = (e) => {
    if (e.target === $("settings")) closeSettings();
  };
  $("end-cancel").onclick = disarmEnd;
  // any click outside the End button cancels the confirmation
  document.addEventListener("pointerdown", (e) => endArmed && !e.target.closest("#end-btn") && disarmEnd(), true);
  $("sheet-done").onclick = closeSheet;
  $("sheet").onclick = (e) => {
    if (e.target === $("sheet")) closeSheet();
  };

  setInterval(() => {
    renderSummary();
    if (set && isStale(set)) leaveSet(lastActivity(set)); // forgotten set: close at its last track
  }, 30000);
  const showController = async () => {
    const name = await invoke("controller").catch(() => null);
    $("status").lastElementChild.textContent = name ? `${name} · Listening to rekordbox` : "Listening to rekordbox";
  };
  showController();
  setInterval(showController, 5000);

  $("stream-btn").onclick = toggleStream;
  $("live-btn").onclick = () => select(selected);
  window.addEventListener("keydown", async (e) => {
    if (e.key === "Escape" && !$("settings").hidden) return closeSettings();
    if (e.key === "Escape" && !$("new-set-sheet").hidden) return closeNewSet();
    if (e.key === "n" && e.metaKey && !set) return (e.preventDefault(), openNewSet()); // ⌘N on the start screen
    if (e.target.closest?.("input, textarea")) return; // typing a set name
    if (e.key === "Escape" && endArmed) return disarmEnd();
    if (e.key === "Escape" && !$("sheet").hidden) return closeSheet();
    if (!set) return;
    if (e.key === "f" && !e.metaKey && !e.ctrlKey) toggleStream();
    if (e.key === "Escape") (await win.isFullscreen()) ? win.setFullscreen(false) : selected !== null && select(selected);
  });
  await win.onResized(syncStream);
  await listen("decks", (e) => {
    decks = e.payload;
    trackMotion(decks);
    addHeardDecks();
    if (set) renderHero();
  });
  await listen("play", (e) => savePlay(e.payload));
});
