# Liveset

A macOS app that follows your rekordbox set as you play it: it shows what's on the decks (with a live
waveform while you mix), keeps the tracklist of each set, and can sync your sets to your own CouchDB.

Everything runs on your Mac. Liveset reads rekordbox's library and the audio files rekordbox has open;
it never changes rekordbox.

## Requirements

- macOS on Apple Silicon
- rekordbox 7, in **Performance** mode (that's where rekordbox keeps play history)

## Download

Get the latest `.dmg` from the **Releases** page. Each published release is built automatically and
its files appear there a few minutes later.

The app isn't notarized by Apple yet, so macOS blocks it the first time ("Liveset is damaged" or "can't be
opened"). After moving it to Applications, run once:

```sh
xattr -dr com.apple.quarantine /Applications/Liveset.app
```

## Using it

1. Start rekordbox in Performance mode.
2. Open Liveset, name your set, press **Start Set**. Tracks already playing join the set.
3. Play. A track joins the set after about 30 seconds on a deck; rekordbox's history confirms it later.
4. Press **■** and confirm to end the set. A set also ends by itself after 90 minutes without a new track.

**Stream mode:** press `F` (or the full-screen button) for a full-screen view to put on a screen or capture
in OBS. `Esc` leaves it.

**Sync:** the gear opens Sync settings. Enter your CouchDB address including the database
(e.g. `https://couch.example.com/liveset`), username and password. Sets, tracklists and covers sync both
ways, live. The password is kept in the macOS Keychain. No CORS setup is needed on the server.

## Development

```sh
pnpm install
pnpm tauri dev      # run the app
pnpm test           # JavaScript tests (sets, sync, covers)
cargo test --manifest-path src-tauri/Cargo.toml   # Rust tests
```

Some tests need real hardware or services and are ignored by default:
`cargo test -- --ignored` reads your rekordbox install, and `COUCH_URL=http://127.0.0.1:5985 pnpm test`
syncs with a throwaway CouchDB (user `dj`, password `testpass`).

**Releasing:** bump `version` in `src-tauri/tauri.conf.json`, push, then publish a release on GitHub
(e.g. tag `v0.2.0`). The "Release build" workflow tests, builds and attaches `Liveset_<version>_aarch64.dmg`
and `Liveset-macos-arm64.zip` to it.

The app icon is `design/icon.svg`; regenerate the icon set with `pnpm tauri icon design/icon.png`.
