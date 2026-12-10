// Two-way sync of sets with a remote CouchDB. Server details live in a _local doc (PouchDB never
// replicates those); the password lives in the macOS Keychain (Rust), never in web storage.
import { db } from "./sets.js";

const { invoke } = window.__TAURI__.core;
const SETTINGS = "_local/sync";

export const loadSettings = () => db.get(SETTINGS).catch(() => ({ _id: SETTINGS, url: "", username: "", enabled: false }));

export const account = (s) => `${s.username}@${new URL(s.url).host}`;
export const loadPassword = (s) => (s.url ? invoke("load_password", { account: account(s) }) : Promise.resolve(null));

/** { error } blocks saving; { warning } is shown but allowed. */
export function checkUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return { error: "Enter the full address, like https://couch.example.com/liveset" };
  }
  if (!/^https?:$/.test(u.protocol)) return { error: "The address must start with https://" };
  if (u.pathname.replace(/\//g, "") === "") return { error: "Add the database name at the end, like …/liveset" };
  if (u.username || u.password) return { error: "Put the username and password in their own fields, not in the address" };
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol === "http:" && !local) return { warning: "Without https, your password travels unencrypted" };
  return {};
}

export async function saveSettings(s) {
  s._rev = (await db.put(s)).rev;
  return s;
}

// a new password replaces the stored one; callers skip this when the field is left empty
export const savePassword = (s, password) => invoke("save_password", { account: account(s), password });

// Requests go through Tauri's HTTP plugin (Rust), so the server needs no CORS setup for the app's origin
// (which is http://127.0.0.1:1430 in dev and tauri://localhost when built). Plain fetch outside Tauri (tests).
const httpFetch = window.__TAURI__?.http?.fetch;
const remote = (s, password) =>
  new window.PouchDB(s.url, {
    ...(s.username ? { auth: { username: s.username, password: password ?? "" } } : {}),
    ...(httpFetch ? { fetch: (url, opts) => httpFetch(url, opts) } : {}),
  });

/** Plain-language reason a request to the server failed. */
export function explain(e) {
  if (e?.status === 401 || e?.status === 403) return "The server refused the username or password";
  if (e?.status === 404) return "The server has no database at that address";
  if (e?.status) return `The server answered with an error (${e.status})`;
  return "Couldn't reach the server. Check the address and your connection";
}

export const testConnection = (s, password) => remote(s, password).info();

let handle = null;
/** Live two-way sync. onStatus gets { state: "syncing" | "synced" | "offline" | "error", at?, error? }. */
export function startSync(s, password, { onStatus, onPulled }) {
  stopSync();
  handle = db
    .sync(remote(s, password), { live: true, retry: true })
    .on("active", () => onStatus({ state: "syncing" }))
    .on("change", (info) => info.direction === "pull" && info.change.docs_written && onPulled())
    .on("paused", (err) => onStatus(err ? { state: "offline", error: err } : { state: "synced", at: new Date() }))
    .on("denied", (err) => onStatus({ state: "error", error: err }))
    .on("error", (err) => onStatus({ state: "error", error: err }));
}

export function stopSync() {
  handle?.cancel();
  handle = null;
}
