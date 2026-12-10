//! Live deck state, read from the audio files rekordbox has open and how fast their offsets move.
use super::{cache_art, open_rekordbox, Play};
use rusqlite::{Connection, OptionalExtension};
use serde::Serialize;
use std::{
    collections::HashMap,
    ffi::{c_int, c_void, CStr},
    path::{Path, PathBuf},
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};
use tauri::{Emitter, Manager, State};

const RB_PROC: &str = "/Applications/rekordbox 7/rekordbox.app/Contents/MacOS/rekordbox";
const TICK: Duration = Duration::from_secs(1);
const SETTLE: f64 = 3.0; // seconds a parked file must be open before it counts as a loaded deck
const PLAY_RATE: std::ops::RangeInclusive<f64> = 0.3..=3.0; // x real-time; faster is analysis or read-ahead

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Deck {
    path: String,
    title: String,
    artist: String,
    art: Option<String>,
    bpm: f64,
    length: i64,
    position: f64,
    playing: bool,
}

/// Offset history of one open file.
#[derive(Clone, Debug, PartialEq)]
struct Seen {
    opened: f64,
    at: f64,
    offset: i64,
    rates: [f64; 2], // last two samples, in multiples of real-time
    deck: bool,
}

impl Seen {
    // Either of the last two samples at real-time speed: rides over one stalled or bursty read.
    fn playing(&self) -> bool {
        self.rates.iter().any(|r| PLAY_RATE.contains(r))
    }
}

/// Folds one offset sample (`now` seconds into the watch) into a file's history.
/// Deck heuristic: rekordbox also opens files for analysis, which sit at offset 0 or race through at
/// many x real-time. A file is a deck once it plays at real-time speed, or sits parked at a non-zero
/// offset for SETTLE seconds; once a deck, it stays one until closed so seeks and bursts don't flicker.
fn observe(prev: Option<&Seen>, now: f64, offset: i64, byte_rate: f64) -> Seen {
    let Some(p) = prev else {
        return Seen { opened: now, at: now, offset, rates: [0.0; 2], deck: false };
    };
    let dt = now - p.at;
    let rate =
        if dt > 0.0 && byte_rate > 0.0 { (offset - p.offset).max(0) as f64 / dt / byte_rate } else { 0.0 };
    let mut s = Seen { opened: p.opened, at: now, offset, rates: [p.rates[1], rate], deck: p.deck };
    s.deck = s.deck || s.playing() || (offset > 0 && rate == 0.0 && now - s.opened >= SETTLE);
    s
}

// libproc (libSystem); works on our own user's processes without root, same as lsof.
unsafe extern "C" {
    fn proc_listallpids(buf: *mut c_void, size: c_int) -> c_int;
    fn proc_pidpath(pid: c_int, buf: *mut c_void, size: u32) -> c_int;
    fn proc_pidinfo(pid: c_int, flavor: c_int, arg: u64, buf: *mut c_void, size: c_int) -> c_int;
    fn proc_pidfdinfo(pid: c_int, fd: c_int, flavor: c_int, buf: *mut c_void, size: c_int) -> c_int;
}
const PROC_PIDLISTFDS: c_int = 1;
const PROC_PIDFDVNODEPATHINFO: c_int = 2;
const PROX_FDTYPE_VNODE: u32 = 1;
// struct vnode_fdinfowithpath: pfi.fi_offset at 8, pvip.vip_path at 176, 1200 bytes total.
const VNODE_INFO_SIZE: usize = 1200;

fn pid_path(pid: i32) -> Option<String> {
    let mut buf = [0u8; 4096];
    let n = unsafe { proc_pidpath(pid, buf.as_mut_ptr().cast(), buf.len() as u32) };
    (n > 0).then(|| String::from_utf8_lossy(&buf[..n as usize]).into_owned())
}

fn find_rekordbox() -> Option<i32> {
    let mut pids = vec![0i32; 8192];
    let n = unsafe { proc_listallpids(pids.as_mut_ptr().cast(), (pids.len() * 4) as c_int) };
    pids.truncate(n.max(0) as usize);
    pids.into_iter().find(|&p| p > 0 && pid_path(p).as_deref() == Some(RB_PROC))
}

/// (fd, path, offset) for every file `pid` has open.
fn open_files(pid: i32) -> Vec<(i32, String, i64)> {
    let size = unsafe { proc_pidinfo(pid, PROC_PIDLISTFDS, 0, std::ptr::null_mut(), 0) };
    let mut fds = vec![[0u32; 2]; size.max(0) as usize / 8]; // struct proc_fdinfo { int32 fd; uint32 type }
    let n = unsafe { proc_pidinfo(pid, PROC_PIDLISTFDS, 0, fds.as_mut_ptr().cast(), (fds.len() * 8) as c_int) };
    fds.truncate(n.max(0) as usize / 8);
    let mut out = Vec::new();
    for [fd, ty] in fds {
        if ty != PROX_FDTYPE_VNODE {
            continue;
        }
        let mut buf = [0u8; VNODE_INFO_SIZE];
        let got = unsafe {
            proc_pidfdinfo(pid, fd as c_int, PROC_PIDFDVNODEPATHINFO, buf.as_mut_ptr().cast(), buf.len() as c_int)
        };
        if got as usize != VNODE_INFO_SIZE {
            continue;
        }
        let offset = i64::from_ne_bytes(buf[8..16].try_into().unwrap());
        let Ok(path) = CStr::from_bytes_until_nul(&buf[176..]) else { continue };
        out.push((fd as i32, path.to_string_lossy().into_owned(), offset));
    }
    out
}

/// The rekordbox track at `path`, with its art cached.
fn lookup(rb: &Connection, path: &str, art_dir: &Path) -> rusqlite::Result<Option<Play>> {
    let p = rb
        .query_row(
            "SELECT COALESCE(c.Title, ''), COALESCE(a.Name, ''), COALESCE(c.BPM, 0) / 100.0,
                    COALESCE(c.Length, 0), COALESCE(c.ID, ''), COALESCE(c.ImagePath, '')
             FROM djmdContent c LEFT JOIN djmdArtist a ON a.ID = c.ArtistID
             WHERE c.FolderPath = ?1 LIMIT 1",
            [path],
            |r| {
                Ok(Play {
                    title: r.get(0)?,
                    artist: r.get(1)?,
                    bpm: r.get(2)?,
                    length: r.get(3)?,
                    content_id: r.get(4)?,
                    rb_image: r.get(5)?,
                    file_path: path.to_string(),
                    ..Default::default()
                })
            },
        )
        .optional()?;
    Ok(p.map(|mut p| {
        p.art = cache_art(&p, art_dir);
        p
    }))
}

/// Where a track's audio sits in its file: first audio byte, and bytes per second of playback.
#[derive(Debug, PartialEq)]
struct Layout {
    start: f64,
    rate: f64,
}

fn is_audio(path: &str) -> bool {
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    matches!(ext.as_str(), "wav" | "aif" | "aiff" | "mp3" | "m4a" | "mp4" | "aac" | "flac" | "alac" | "ogg")
}

/// Exact layout from a WAV header (fmt byte rate, data chunk start); None for other formats or odd headers.
fn wav_layout(path: &str) -> Option<Layout> {
    use std::io::Read;
    let mut head = vec![0u8; 64 * 1024];
    let n = std::fs::File::open(path).ok()?.read(&mut head).ok()?;
    let head = &head[..n];
    if head.get(0..4)? != b"RIFF" || head.get(8..12)? != b"WAVE" {
        return None;
    }
    let le32 = |i: usize| Some(u32::from_le_bytes(head.get(i..i + 4)?.try_into().ok()?) as usize);
    let (mut i, mut rate) = (12, None);
    while i + 8 <= head.len() {
        let len = le32(i + 4)?;
        match &head[i..i + 4] {
            b"fmt " => rate = Some(le32(i + 16)? as f64),
            b"data" => return Some(Layout { start: (i + 8) as f64, rate: rate.filter(|r| *r > 0.0)? }),
            _ => {}
        }
        i += 8 + len + (len & 1);
    }
    None
}

#[derive(Default)]
struct Watcher {
    t0: Option<Instant>,
    pid: Option<i32>,
    tracks: HashMap<String, Option<(Play, Layout)>>, // path -> track and where its audio sits; None = not a track
    seen: HashMap<(i32, String), Seen>,
}

impl Watcher {
    fn tick(&mut self, art_dir: &Path) -> Vec<Deck> {
        let now = self.t0.get_or_insert_with(Instant::now).elapsed().as_secs_f64();
        if !self.pid.is_some_and(|p| pid_path(p).as_deref() == Some(RB_PROC)) {
            self.pid = find_rekordbox();
        }
        let Some(pid) = self.pid else {
            self.seen.clear();
            return Vec::new();
        };
        let mut rb = None;
        let mut seen = HashMap::new();
        let mut decks = Vec::new();
        for (fd, path, offset) in open_files(pid) {
            if !is_audio(&path) {
                continue;
            }
            if !self.tracks.contains_key(&path) {
                let rb = match rb.get_or_insert_with(open_rekordbox) {
                    Ok(c) => c,
                    Err(e) => {
                        eprintln!("deck lookup failed: {e}");
                        continue;
                    }
                };
                match lookup(rb, &path, art_dir) {
                    Ok(t) => {
                        let t = t.map(|t| {
                            let layout = wav_layout(&path).unwrap_or_else(|| {
                                // shortcut: non-WAV guesses bytes/s from file size, so embedded art and VBR skew the position
                                let size = std::fs::metadata(&path).map_or(0, |m| m.len()) as f64;
                                Layout { start: 0.0, rate: if t.length > 0 { size / t.length as f64 } else { 0.0 } }
                            });
                            (t, layout)
                        });
                        self.tracks.insert(path.clone(), t);
                    }
                    Err(e) => {
                        eprintln!("deck lookup failed: {e}");
                        continue;
                    }
                }
            }
            let Some((t, layout)) = &self.tracks[&path] else { continue };
            let key = (fd, path);
            let s = observe(self.seen.get(&key), now, offset, layout.rate);
            if s.deck {
                let position = if layout.rate > 0.0 { (offset as f64 - layout.start).max(0.0) / layout.rate } else { 0.0 };
                decks.push((s.opened, fd, Deck {
                    path: key.1.clone(),
                    title: t.title.clone(),
                    artist: t.artist.clone(),
                    art: t.art.clone(),
                    bpm: t.bpm,
                    length: t.length,
                    position: position.min(t.length as f64),
                    playing: s.playing(),
                }));
            }
            seen.insert(key, s);
        }
        self.seen = seen;
        // Newest-loaded first; fd order breaks ties for files already open when we started watching.
        decks.sort_by(|a, b| b.0.total_cmp(&a.0).then(b.1.cmp(&a.1)));
        decks.into_iter().map(|d| d.2).collect()
    }
}

pub struct Decks(Mutex<Vec<Deck>>);

impl Decks {
    pub fn new() -> Self {
        Decks(Mutex::new(Vec::new()))
    }
}

#[tauri::command]
pub fn current_decks(decks: State<Decks>) -> Vec<Deck> {
    decks.0.lock().unwrap().clone()
}

pub fn watch_loop(app: tauri::AppHandle, art_dir: PathBuf) {
    let mut w = Watcher::default();
    loop {
        let decks = w.tick(&art_dir);
        let state = app.state::<Decks>();
        let mut cur = state.0.lock().unwrap();
        if *cur != decks {
            let _ = app.emit("decks", &decks);
            *cur = decks;
        }
        drop(cur);
        thread::sleep(TICK);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wav_layout_reads_byte_rate_and_data_start() {
        let mut f = b"RIFF\0\0\0\0WAVE".to_vec();
        f.extend(b"JUNK"); f.extend(&4u32.to_le_bytes()); f.extend(&[0; 4]);
        f.extend(b"fmt "); f.extend(&16u32.to_le_bytes());
        f.extend(&[1, 0, 2, 0]); f.extend(&44100u32.to_le_bytes()); f.extend(&176400u32.to_le_bytes()); f.extend(&[4, 0, 16, 0]);
        f.extend(b"data"); f.extend(&8u32.to_le_bytes()); f.extend(&[0; 8]);
        let path = std::env::temp_dir().join(format!("liveset-layout-{}.wav", std::process::id()));
        std::fs::write(&path, &f).unwrap();
        let got = wav_layout(path.to_str().unwrap());
        std::fs::remove_file(&path).unwrap();
        assert_eq!(got, Some(Layout { start: 56.0, rate: 176400.0 }));
        assert_eq!(wav_layout("/nonexistent.wav"), None);
    }

    #[test]
    fn only_audio_files_are_looked_up() {
        assert!(is_audio("/x/Track.WAV") && is_audio("/x/a.b.flac"));
        assert!(!is_audio("/System/Library/Fonts/SFNS.ttf") && !is_audio("/x/master.db-wal"));
    }

    /// Feeds (seconds, offset) samples at 1000 bytes/s and returns the final history.
    fn run(samples: &[(f64, i64)]) -> Seen {
        let mut s: Option<Seen> = None;
        for &(t, off) in samples {
            s = Some(observe(s.as_ref(), t, off, 1000.0));
        }
        s.unwrap()
    }

    #[test]
    fn analysis_file_at_zero_is_never_a_deck() {
        let s = run(&[(0.0, 0), (1.0, 0), (2.0, 0), (10.0, 0)]);
        assert!(!s.deck && !s.playing());
    }

    #[test]
    fn real_time_reads_are_playing() {
        let s = run(&[(0.0, 5000), (1.0, 6000)]);
        assert!(s.deck && s.playing());
    }

    #[test]
    fn fast_reads_are_analysis() {
        let s = run(&[(0.0, 0), (1.0, 50_000), (2.0, 100_000), (5.0, 250_000)]);
        assert!(!s.deck && !s.playing());
    }

    #[test]
    fn one_stall_or_burst_keeps_playing() {
        assert!(run(&[(0.0, 0), (1.0, 1000), (2.0, 1000)]).playing(), "stall");
        assert!(run(&[(0.0, 0), (1.0, 1000), (2.0, 20_000)]).playing(), "read-ahead burst");
    }

    #[test]
    fn stopped_deck_stays_a_deck() {
        let s = run(&[(0.0, 0), (1.0, 1000), (2.0, 1000), (3.0, 1000)]);
        assert!(s.deck && !s.playing());
    }

    #[test]
    fn parked_file_becomes_a_deck_after_settling() {
        assert!(!run(&[(0.0, 5000), (1.0, 5000)]).deck);
        let s = run(&[(0.0, 5000), (1.0, 5000), (2.0, 5000), (3.0, 5000)]);
        assert!(s.deck && !s.playing());
    }

    #[test]
    #[ignore] // needs rekordbox running: cargo test -- --ignored --nocapture
    fn reads_live_decks() {
        let pid = find_rekordbox().expect("rekordbox not running");
        let files = open_files(pid);
        println!("pid {pid}, {} open files", files.len());
        let art = std::env::temp_dir();
        let mut w = Watcher::default();
        for i in 0..5 {
            let decks = w.tick(&art);
            println!("tick {i}: {}", serde_json::to_string_pretty(&decks).unwrap());
            thread::sleep(TICK);
        }
        for (k, s) in &w.seen {
            println!("{:>3} off={:>10} rates={:.2?} deck={} {}", k.0, s.offset, s.rates, s.deck, k.1);
        }
    }
}
