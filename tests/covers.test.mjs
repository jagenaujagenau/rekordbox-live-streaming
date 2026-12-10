// Checks src/covers.js against a real PouchDB. Node has no image decoder, so createImageBitmap and
// OffscreenCanvas are stubbed; hashing, dedup and attachments are real. `pnpm test`
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const PouchDB = require("pouchdb-core").plugin(require("pouchdb-adapter-memory"));
const files = { "/art/a.jpg": "IMAGE-A", "/art/a-copy.jpg": "IMAGE-A", "/art/b.png": "IMAGE-B" };
let decoded = 0;
globalThis.window = { PouchDB, __TAURI__: { core: { convertFileSrc: (p) => `asset://localhost${p}` } } };
globalThis.fetch = async (url) => {
  const body = files[url.replace("asset://localhost", "")];
  return body ? new Response(new Blob([body])) : new Response(null, { status: 404 });
};
globalThis.createImageBitmap = async () => (decoded++, { width: 1400, height: 1000 });
globalThis.OffscreenCanvas = class {
  constructor(w, h) { Object.assign(this, { width: w, height: h }); }
  getContext() { return { drawImage() {} }; }
  async convertToBlob(o) { return new Blob([`jpeg ${this.width}x${this.height} q${o.quality}`], { type: o.type }); }
};
const C = await import("../src/covers.js");
const S = await import("../src/sets.js");

const a = await C.storeCover("/art/a.jpg");
assert.match(a, /^art:[0-9a-f]{32}$/);
assert.equal(await C.storeCover("/art/a-copy.jpg"), a, "same image bytes, one stored cover");
assert.equal(decoded, 1, "an already-stored cover isn't decoded again");
assert.notEqual(await C.storeCover("/art/b.png"), a);
assert.equal(await C.storeCover("/art/missing.jpg"), null, "missing file: no cover, no crash");

const att = await S.db.getAttachment(a, "cover");
assert.equal(att.toString(), "jpeg 600x429 q0.85", "shrunk to 600 px on the long side, JPEG");
assert.ok((await C.coverUrl(a)).startsWith("blob:"), "displayable URL");
assert.equal(await C.coverUrl("art:nope"), null);
assert.deepEqual(await S.listSets(), [], "covers never show up as sets");
console.log("covers.js: all checks passed");
