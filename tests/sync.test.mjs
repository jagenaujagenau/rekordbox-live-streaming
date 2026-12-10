// Checks src/sync.js. The address checks always run; with COUCH_URL set (e.g. a throwaway CouchDB in
// Docker, user dj / password testpass), it also syncs sets with that server for real. `pnpm test`
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const PouchDB = require("pouchdb-core")
  .plugin(require("pouchdb-adapter-memory"))
  .plugin(require("pouchdb-adapter-http"))
  .plugin(require("pouchdb-replication"));
const keychain = new Map();
globalThis.window = {
  PouchDB,
  __TAURI__: { core: { invoke: async (cmd, a) => (cmd === "save_password" ? keychain.set(a.account, a.password) : keychain.get(a.account) ?? null) } },
};
const Y = await import("../src/sync.js");
const S = await import("../src/sets.js");

assert.ok(Y.checkUrl("couch.example.com").error, "needs a full address");
assert.ok(Y.checkUrl("ftp://x/db").error, "http(s) only");
assert.ok(Y.checkUrl("https://couch.example.com").error, "needs a database name");
assert.ok(Y.checkUrl("https://dj:pw@couch.example.com/liveset").error, "no credentials in the address");
assert.ok(Y.checkUrl("http://couch.example.com/liveset").warning, "plain http to another machine warns");
assert.deepEqual(Y.checkUrl("http://localhost:5984/liveset"), {}, "plain http on this Mac is fine");
assert.deepEqual(Y.checkUrl("https://couch.example.com/liveset"), {});
assert.equal(Y.explain({ status: 401 }), "The server refused the username or password");
assert.match(Y.explain(new TypeError("Load failed")), /Couldn't reach the server/);

if (!process.env.COUCH_URL) {
  console.log("sync.js: address checks passed (set COUCH_URL to also test live sync)");
  process.exit(0);
}
const url = `${process.env.COUCH_URL}/liveset-test-${process.pid}`;
const settings = { _id: "_local/sync", url, username: "dj", enabled: true };
await assert.rejects(Y.testConnection(settings, "wrong"), (e) => e.status === 401, "wrong password is refused");
await Y.saveSettings(settings);
await Y.savePassword(settings, "testpass");
assert.equal(keychain.get(Y.account(settings)), "testpass", "password goes to the keychain");
assert.equal((await Y.loadSettings()).url, url, "settings persist locally");
assert.equal((await S.db.allDocs()).rows.length, 0, "settings doc is _local, never a set");

const set = await S.startSet("Synced Set");
let pulled = 0;
const password = await Y.loadPassword(settings);
const synced = new Promise((resolve) =>
  Y.startSync(settings, password, { onStatus: (s) => s.state === "synced" && resolve(), onPulled: () => pulled++ }),
);
await synced;
const auth = { headers: { authorization: "Basic " + Buffer.from("dj:testpass").toString("base64") } };
const onServer = await (await fetch(`${url}/${encodeURIComponent(set._id)}`, auth)).json();
assert.equal(onServer.name, "Synced Set", "local set pushed to the server");
const local = await (await fetch(`${url}/_local/sync`, auth)).json();
assert.equal(local.error, "not_found", "server settings never leave this Mac");

// a set created on another Mac arrives here
await fetch(`${url}/set:2026-12-11 20:00:00.000 +00:00`, { ...auth, method: "PUT", headers: { ...auth.headers, "content-type": "application/json" },
  body: JSON.stringify({ name: "From the laptop", started_at: "2026-12-11 20:00:00.000 +00:00", ended_at: null, plays: [] }) });
for (let i = 0; i < 50 && !(await S.listSets()).some((s) => s.name === "From the laptop"); i++) await new Promise((r) => setTimeout(r, 100));
assert.ok((await S.listSets()).some((s) => s.name === "From the laptop"), "remote set pulled");
assert.ok(pulled > 0, "UI is told about pulled sets");
Y.stopSync();
await fetch(url, { ...auth, method: "DELETE" });
console.log("sync.js: address checks and live sync with CouchDB passed");
