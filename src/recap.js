// The end-of-set recap: the same stats shown in the sheet and drawn into a shareable 4:5 image.
import { recap, parseTime } from "./sets.js";
import { coverUrl } from "./covers.js";

const { convertFileSrc } = window.__TAURI__.core;

/** Step line of BPM over the set (each track holds its tempo until the next), as [x, y] in a w×h box. */
export function bpmSteps(r, w, h) {
  const { curve, bpmMin, bpmMax } = r;
  if (!curve.length) return [];
  const span = Math.max(r.ms / 1000, curve.at(-1).t + 1);
  const lo = bpmMin - 2, hi = bpmMax + 2;
  const y = (bpm) => h - ((bpm - lo) / (hi - lo)) * h;
  const pts = [];
  curve.forEach((c, i) => {
    const x0 = (c.t / span) * w, x1 = ((curve[i + 1]?.t ?? span) / span) * w;
    pts.push([x0, y(c.bpm)], [x1, y(c.bpm)]);
  });
  return pts;
}

export const fmtTime = (ms) => {
  const m = Math.round(ms / 60000);
  return m >= 60 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m` : `${m}m`;
};

/** The recap's stat tiles: [value, label]. */
export const tiles = (r) => [
  [fmtTime(r.ms), "Time"],
  [String(r.tracks), r.tracks === 1 ? "Track" : "Tracks"],
  [r.bpmMin === r.bpmMax ? String(r.bpm || "–") : `${r.bpmMin}–${r.bpmMax}`, "BPM"],
  [r.artist || "–", "Most Played"],
];

// Covers come in through fetch + ImageBitmap so the canvas stays exportable (an <img> from the asset protocol would taint it).
async function bitmap(p) {
  const url = (p.art_id && (await coverUrl(p.art_id))) || (p.art && convertFileSrc(p.art));
  if (!url) return null;
  try {
    return await createImageBitmap(await (await fetch(url)).blob());
  } catch {
    return null;
  }
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

function fit(ctx, text, max) {
  if (ctx.measureText(text).width <= max) return text;
  while (text.length > 1 && ctx.measureText(`${text}…`).width > max) text = text.slice(0, -1);
  return `${text.trimEnd()}…`;
}

const FONT = "system-ui, -apple-system, sans-serif";

/** The recap as a 1080×1350 PNG. */
export async function recapImage(set) {
  const W = 1080, H = 1350, PAD = 96, IW = W - PAD * 2;
  const r = recap(set);
  const covers = (await Promise.all(set.plays.slice(0, 8).map(bitmap))).filter(Boolean);
  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext("2d");

  // backdrop: the first cover, blown up and blurred, under a dark wash
  ctx.fillStyle = "#101014";
  ctx.fillRect(0, 0, W, H);
  if (covers[0]) {
    // WebKit ignores ctx.filter on OffscreenCanvas: shrink to a few pixels and scale back up for the blur
    const tiny = new OffscreenCanvas(9, 11);
    tiny.getContext("2d").drawImage(covers[0], 0, 0, 9, 11);
    ctx.imageSmoothingQuality = "high";
    ctx.globalAlpha = 0.9;
    ctx.drawImage(tiny, -120, -120, W + 240, H + 240);
    ctx.globalAlpha = 1;
  }
  const wash = ctx.createLinearGradient(0, 0, 0, H);
  wash.addColorStop(0, "rgb(16 16 20 / 0.35)");
  wash.addColorStop(1, "rgb(16 16 20 / 0.85)");
  ctx.fillStyle = wash;
  ctx.fillRect(0, 0, W, H);

  // heading
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = "rgb(255 255 255 / 0.62)";
  ctx.font = `600 26px ${FONT}`;
  ctx.fillText("SET RECAP", PAD, 150);
  ctx.fillStyle = "#fff";
  ctx.font = `800 68px ${FONT}`;
  ctx.fillText(fit(ctx, set.name, IW), PAD, 228);
  ctx.fillStyle = "rgb(255 255 255 / 0.62)";
  ctx.font = `500 30px ${FONT}`;
  const day = parseTime(set.started_at).toLocaleDateString([], { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  ctx.fillText(r.genre ? `${day} · ${r.genre}` : day, PAD, 278);

  // cover mosaic: up to two rows of four, a short last row centered
  const GAP = 16, S = (IW - GAP * 3) / 4, top = 336;
  const rows = covers.length > 4 ? 2 : 1;
  covers.forEach((c, i) => {
    const inRow = Math.min(4, covers.length - Math.floor(i / 4) * 4);
    const x = PAD + (IW - (inRow * S + (inRow - 1) * GAP)) / 2 + (i % 4) * (S + GAP), y = top + Math.floor(i / 4) * (S + GAP);
    const k = Math.max(S / c.width, S / c.height);
    ctx.save();
    roundRect(ctx, x, y, S, S, 26);
    ctx.clip();
    ctx.drawImage(c, x + (S - c.width * k) / 2, y + (S - c.height * k) / 2, c.width * k, c.height * k);
    ctx.restore();
  });

  // BPM over the set
  const gy = top + rows * (S + GAP) + 40, GH = 150;
  const pts = bpmSteps(r, IW, GH).map(([x, y]) => [PAD + x, gy + y]);
  if (pts.length) {
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    const area = new Path2D();
    pts.forEach(([x, y], i) => (i ? area.lineTo(x, y) : area.moveTo(x, y)));
    area.lineTo(pts.at(-1)[0], gy + GH);
    area.lineTo(pts[0][0], gy + GH);
    const fill = ctx.createLinearGradient(0, gy, 0, gy + GH);
    fill.addColorStop(0, "rgb(255 255 255 / 0.22)");
    fill.addColorStop(1, "rgb(255 255 255 / 0)");
    ctx.fillStyle = fill;
    ctx.fill(area);
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 5;
    ctx.lineJoin = "round";
    ctx.stroke();
  }

  // stat tiles
  const ty = gy + GH + 60, TW = IW / 4;
  tiles(r).forEach(([value, label], i) => {
    const x = PAD + i * TW;
    ctx.fillStyle = "#fff";
    let size = 52; // shrink long values (a BPM range, an artist) before cutting them
    do ctx.font = `700 ${size}px ${FONT}`;
    while (ctx.measureText(value).width > TW - 20 && (size -= 2) > 30);
    ctx.fillText(fit(ctx, value, TW - 20), x, ty + 52);
    ctx.fillStyle = "rgb(255 255 255 / 0.62)";
    ctx.font = `500 24px ${FONT}`;
    ctx.fillText(label, x, ty + 92);
  });

  ctx.fillStyle = "rgb(255 255 255 / 0.38)";
  ctx.font = `600 24px ${FONT}`;
  ctx.fillText("Liveset", PAD, H - 72);
  return canvas.convertToBlob({ type: "image/png" });
}
