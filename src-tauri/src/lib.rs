mod decks;
mod waveform;
mod controller;
mod secrets;
mod export;
use lofty::prelude::*;
use lofty::picture::PictureType;
use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::Mutex,
    thread,
    time::Duration,
};
use tauri::{Emitter, Manager, State};

// rekordbox 6/7 encrypts master.db with this fixed SQLCipher key (same for every install; see pyrekordbox).
const RB_KEY: &str = "402fd482c38817c35ffa8ffb8c7d93143b749e7d315df7a81732a1ff43608497";
const POLL: Duration = Duration::from_secs(2);

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
struct Play {
    rb_id: String,
    played_at: String,
    title: String,
    artist: String,
    album: String,
    genre: String,
    label: String,
    key: String,
    bpm: f64,
    length: i64,
    year: i64,
    art: Option<String>,
    #[serde(skip)]
    content_id: String,
    #[serde(rename = "path")] // lets the UI match a history play to the deck that played it
    file_path: String,
    #[serde(skip)]
    rb_image: String,
}

fn rb_dir() -> PathBuf {
    PathBuf::from(std::env::var("HOME").unwrap_or_default()).join("Library/Pioneer/rekordbox")
}

/// History rows rekordbox wrote at or after `since` (created_at strings share one format, so they sort as text).
fn read_history(rb: &Connection, since: &str) -> rusqlite::Result<Vec<Play>> {
    let mut stmt = rb.prepare(
        "SELECT h.ID, h.created_at, COALESCE(c.Title, ''), COALESCE(a.Name, ''),
                COALESCE(al.Name, ''), COALESCE(g.Name, ''), COALESCE(l.Name, ''), COALESCE(k.ScaleName, ''),
                COALESCE(c.BPM, 0) / 100.0, COALESCE(c.Length, 0), COALESCE(c.ReleaseYear, 0),
                COALESCE(c.ID, ''), COALESCE(c.FolderPath, ''), COALESCE(c.ImagePath, '')
         FROM djmdSongHistory h
         LEFT JOIN djmdContent c ON c.ID = h.ContentID
         LEFT JOIN djmdArtist a ON a.ID = c.ArtistID
         LEFT JOIN djmdAlbum al ON al.ID = c.AlbumID
         LEFT JOIN djmdGenre g ON g.ID = c.GenreID
         LEFT JOIN djmdLabel l ON l.ID = c.LabelID
         LEFT JOIN djmdKey k ON k.ID = c.KeyID
         WHERE h.created_at >= ?1
         ORDER BY h.created_at",
    )?;
    let rows = stmt.query_map([since], |r| {
        Ok(Play {
            rb_id: r.get(0)?,
            played_at: r.get(1)?,
            title: r.get(2)?,
            artist: r.get(3)?,
            album: r.get(4)?,
            genre: r.get(5)?,
            label: r.get(6)?,
            key: r.get(7)?,
            bpm: r.get(8)?,
            length: r.get(9)?,
            year: r.get(10)?,
            content_id: r.get(11)?,
            file_path: r.get(12)?,
            rb_image: r.get(13)?,
            art: None,
        })
    })?;
    rows.collect()
}

/// Embedded cover from the audio file (full resolution), else rekordbox's own artwork thumbnail.
fn find_art(p: &Play) -> Option<(Vec<u8>, &'static str)> {
    let embedded = lofty::read_from_path(&p.file_path).ok().and_then(|f| {
        let pics: Vec<_> = f.tags().iter().flat_map(|t| t.pictures()).collect();
        let pic = pics.iter().find(|p| p.pic_type() == PictureType::CoverFront).or(pics.first())?;
        let ext = match pic.mime_type().map(|m| m.as_str()) {
            Some("image/png") => "png",
            _ => "jpg",
        };
        Some((pic.data().to_vec(), ext))
    });
    embedded.or_else(|| {
        if p.rb_image.is_empty() {
            return None;
        }
        let path = rb_dir().join("share").join(p.rb_image.trim_start_matches('/'));
        std::fs::read(path).ok().map(|b| (b, "jpg"))
    })
}

/// Writes the cover once per track into `art_dir`; returns the cached file path.
fn cache_art(p: &Play, art_dir: &Path) -> Option<String> {
    if p.content_id.is_empty() {
        return None;
    }
    for ext in ["jpg", "png"] {
        let cached = art_dir.join(format!("{}.{ext}", p.content_id));
        if cached.exists() {
            return Some(cached.to_string_lossy().into_owned());
        }
    }
    let (bytes, ext) = find_art(p)?;
    let path = art_dir.join(format!("{}.{ext}", p.content_id));
    std::fs::write(&path, bytes).ok()?;
    Some(path.to_string_lossy().into_owned())
}

/// Where the running set is in rekordbox's history: rows logged at or after `since`, each reported once.
/// `carry` holds tracks already playing when the set started (file path, when that deck started): rekordbox
/// logged them before the set began, so their rows are matched by file from that moment instead.
struct Follow {
    since: String,
    carry: Vec<(String, String)>,
    emitted: HashSet<String>,
}

/// New plays for the running set, with their art cached. Plays exist only inside sets; the UI stores them.
fn poll_history(rb: &Connection, f: &mut Follow, art_dir: &Path) -> rusqlite::Result<Vec<Play>> {
    let from = f.carry.iter().map(|(_, at)| at.as_str()).chain([f.since.as_str()]).min().unwrap_or_default().to_string();
    let mut new = Vec::new();
    for mut p in read_history(rb, &from)? {
        let carried = f.carry.iter().position(|(path, at)| *path == p.file_path && p.played_at >= *at);
        if (p.played_at < f.since && carried.is_none()) || !f.emitted.insert(p.rb_id.clone()) {
            continue;
        }
        if let Some(i) = carried {
            f.carry.swap_remove(i); // each carried deck matches its one row
        }
        if p.played_at > f.since {
            f.since = p.played_at.clone(); // rows come oldest first; `>=` plus `emitted` covers ties
        }
        p.art = cache_art(&p, art_dir);
        new.push(p);
    }
    Ok(new)
}

/// The running set's position in rekordbox's history; None while no set runs.
struct History(Mutex<Option<Follow>>);

/// Starts reporting plays logged since `since` (the set's start, in rekordbox's
/// "YYYY-MM-DD HH:MM:SS.sss +00:00") plus the tracks in `playing` ([file path, deck start]),
/// or stops with `since: None` when the set ends.
#[tauri::command]
fn follow_history(since: Option<String>, playing: Option<Vec<(String, String)>>, history: State<History>) {
    *history.0.lock().unwrap() =
        since.map(|since| Follow { since, carry: playing.unwrap_or_default(), emitted: HashSet::new() });
}

fn open_rekordbox() -> rusqlite::Result<Connection> {
    let rb = Connection::open_with_flags(rb_dir().join("master.db"), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    rb.pragma_update(None, "key", RB_KEY)?;
    Ok(rb)
}

fn poll_loop(app: tauri::AppHandle, art_dir: PathBuf) {
    use std::os::unix::fs::MetadataExt;
    // Opening costs ~45 ms (SQLCipher key derivation) vs µs per query, so keep one connection.
    // Reopen on error, or when rekordbox swaps in a new master.db (different inode).
    let mut rb: Option<(Connection, u64)> = None;
    loop {
        thread::sleep(POLL);
        let history = app.state::<History>();
        let mut follow = history.0.lock().unwrap();
        let Some(f) = follow.as_mut() else { continue };
        let ino = std::fs::metadata(rb_dir().join("master.db")).map_or(0, |m| m.ino());
        if rb.as_ref().is_none_or(|(_, i)| *i != ino) {
            rb = open_rekordbox().map_err(|e| eprintln!("rekordbox open failed: {e}")).ok().map(|c| (c, ino));
        }
        let Some((conn, _)) = &rb else { continue };
        match poll_history(conn, f, &art_dir) {
            Ok(new) => {
                for p in new {
                    let _ = app.emit("play", &p);
                }
            }
            Err(e) => {
                eprintln!("rekordbox poll failed: {e}");
                rb = None;
            }
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_http::init()) // sync requests go through Rust: no browser CORS, any CouchDB works
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            let art_dir = dir.join("art");
            std::fs::create_dir_all(&art_dir)?;
            app.manage(History(Mutex::new(None)));
            app.manage(decks::Decks::new());
            let handle = app.handle().clone();
            let deck_art = art_dir.clone();
            thread::spawn(move || poll_loop(handle, art_dir));
            let handle = app.handle().clone();
            thread::spawn(move || decks::watch_loop(handle, deck_art));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![follow_history, decks::current_decks, waveform::waveform, controller::controller, secrets::save_password, secrets::load_password, export::save_export, export::copy_text])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fake_rekordbox() -> Connection {
        let rb = Connection::open_in_memory().unwrap();
        rb.execute_batch(
            "CREATE TABLE djmdArtist (ID TEXT, Name TEXT);
             CREATE TABLE djmdAlbum (ID TEXT, Name TEXT);
             CREATE TABLE djmdGenre (ID TEXT, Name TEXT);
             CREATE TABLE djmdLabel (ID TEXT, Name TEXT);
             CREATE TABLE djmdKey (ID TEXT, ScaleName TEXT);
             CREATE TABLE djmdContent (ID TEXT, Title TEXT, ArtistID TEXT, AlbumID TEXT, GenreID TEXT,
                 LabelID TEXT, KeyID TEXT, BPM INTEGER, Length INTEGER, ReleaseYear INTEGER,
                 FolderPath TEXT, ImagePath TEXT);
             CREATE TABLE djmdSongHistory (ID TEXT, ContentID TEXT, created_at TEXT);
             INSERT INTO djmdArtist VALUES ('a1', 'Underworld');
             INSERT INTO djmdKey VALUES ('k1', 'Gm');
             INSERT INTO djmdContent VALUES
                 ('c1', 'Born Slippy', 'a1', NULL, NULL, NULL, 'k1', 14007, 584, 1995, '/nope.mp3', ''),
                 ('c2', 'No Artist', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
             INSERT INTO djmdSongHistory VALUES ('h1', 'c1', '2026-12-10 20:00:00.000 +00:00');",
        )
        .unwrap();
        rb
    }

    #[test]
    fn follows_the_running_set_once_per_play() {
        let rb = fake_rekordbox(); // h1 logged at 20:00
        let art = std::env::temp_dir();
        let mut f = Follow { since: "2026-12-10 20:01:00.000 +00:00".into(), carry: vec![], emitted: HashSet::new() };
        assert!(poll_history(&rb, &mut f, &art).unwrap().is_empty(), "plays before the set started are ignored");

        rb.execute("INSERT INTO djmdSongHistory VALUES ('h2', 'c1', '2026-12-10 20:05:00.000 +00:00')", []).unwrap();
        let got = poll_history(&rb, &mut f, &art).unwrap();
        assert_eq!(got.len(), 1);
        let p = &got[0];
        assert_eq!((p.rb_id.as_str(), p.title.as_str(), p.artist.as_str()), ("h2", "Born Slippy", "Underworld"));
        assert_eq!((p.bpm, p.length, p.year, p.art.clone()), (140.07, 584, 1995, None));
        assert!(poll_history(&rb, &mut f, &art).unwrap().is_empty(), "each play is reported once");

        // same timestamp as the last one: still reported, exactly once
        rb.execute("INSERT INTO djmdSongHistory VALUES ('h3', 'c2', '2026-12-10 20:05:00.000 +00:00')", []).unwrap();
        let got = poll_history(&rb, &mut f, &art).unwrap();
        assert_eq!(got.iter().map(|p| p.rb_id.as_str()).collect::<Vec<_>>(), vec!["h3"]);
        assert_eq!((got[0].title.as_str(), got[0].artist.as_str()), ("No Artist", ""));
    }

    #[test]
    fn tracks_playing_when_the_set_starts_join_it() {
        let rb = fake_rekordbox(); // h1: c1 (/nope.mp3) logged at 20:00, an earlier play of the same file
        rb.execute_batch(
            "INSERT INTO djmdSongHistory VALUES ('h2', 'c1', '2026-12-10 20:04:00.000 +00:00');  -- the deck playing at start
             INSERT INTO djmdSongHistory VALUES ('h3', 'c2', '2026-12-10 20:05:00.000 +00:00');  -- another track, before the set
             INSERT INTO djmdSongHistory VALUES ('h4', 'c2', '2026-12-10 20:12:00.000 +00:00');  -- after the set started",
        )
        .unwrap();
        let mut f = Follow {
            since: "2026-12-10 20:10:00.000 +00:00".into(),
            carry: vec![("/nope.mp3".into(), "2026-12-10 20:03:00.000 +00:00".into())],
            emitted: HashSet::new(),
        };
        let got = poll_history(&rb, &mut f, &std::env::temp_dir()).unwrap();
        assert_eq!(got.iter().map(|p| p.rb_id.as_str()).collect::<Vec<_>>(), vec!["h2", "h4"]);
        assert!(f.carry.is_empty(), "a carried deck is matched once");
        assert_eq!(f.since, "2026-12-10 20:12:00.000 +00:00", "carried rows never move the cursor back");
        assert!(poll_history(&rb, &mut f, &std::env::temp_dir()).unwrap().is_empty());
    }

    #[test]
    #[ignore] // needs a real rekordbox install: cargo test -- --ignored
    fn reads_real_history_with_art() {
        let rb = open_rekordbox().unwrap();
        let plays = read_history(&rb, "").unwrap();
        assert!(!plays.is_empty());
        let art = plays.iter().filter_map(find_art).count();
        println!("{} plays, {} with art", plays.len(), art);
        assert!(art > 0);
    }
}

