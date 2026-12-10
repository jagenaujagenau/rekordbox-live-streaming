// Covers travel with the sets: each one is a PouchDB doc ("art:<hash of the original image>") holding a
// small JPEG attachment, so replication carries it to other Macs and albums share one copy.
import { db } from "./sets.js";

const { convertFileSrc } = window.__TAURI__.core;
const MAX_PX = 600; // plenty for the largest card; keeps a cover around 50-100 KB to sync

async function shrink(blob) {
  const img = await createImageBitmap(blob);
  const scale = Math.min(1, MAX_PX / Math.max(img.width, img.height));
  const canvas = new OffscreenCanvas(Math.round(img.width * scale), Math.round(img.height * scale));
  canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });
}

// base64 attachment data works in PouchDB everywhere (Blob is browser-only)
async function toBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function hashOf(blob) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()));
  return [...digest.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const stored = new Map(); // local art path -> Promise<art id | null>, so repeat calls are free

/** Stores the cover at local path `art` (Rust's art cache) in PouchDB; resolves to its id, or null. */
export function storeCover(art) {
  if (!stored.has(art)) {
    stored.set(art, (async () => {
      const res = await fetch(convertFileSrc(art));
      if (!res.ok) return null;
      const original = await res.blob();
      const _id = `art:${await hashOf(original)}`; // same image bytes -> same id on every Mac
      const exists = await db.get(_id).then(() => true, () => false);
      if (!exists) {
        const data = await toBase64(await shrink(original));
        await db.put({ _id, _attachments: { cover: { content_type: "image/jpeg", data } } }).catch((e) => {
          if (e.status !== 409) throw e; // stored meanwhile (or synced in): fine
        });
      }
      return _id;
    })().catch((e) => (console.error("cover not stored", e), null)));
  }
  return stored.get(art);
}

const urls = new Map(); // art id -> Promise<object URL | null>
/** A displayable URL for a stored cover, or null if this Mac doesn't have it (yet). */
export function coverUrl(id) {
  if (!urls.has(id)) {
    urls.set(id, db.getAttachment(id, "cover").then(
      (data) => URL.createObjectURL(data instanceof Blob ? data : new Blob([data], { type: "image/jpeg" })),
      () => (urls.delete(id), null), // not here yet (sync may still bring it): ask again next time
    ));
  }
  return urls.get(id);
}
