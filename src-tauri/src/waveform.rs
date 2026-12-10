//! Waveform and beat grid from rekordbox's own analysis files (ANLZ0000.DAT / .EXT).
use super::{open_rekordbox, rb_dir};
use serde::Serialize;
use std::collections::HashMap;

#[derive(Serialize, Debug, PartialEq)]
pub struct Waveform {
    /// PWV5 entries, 150 per second. Bits 15-13 red, 12-10 green, 9-7 blue, 6-2 height (0-31).
    color: Vec<u16>,
    /// PQTZ beat grid: (beat in bar 1-4, time in ms).
    beats: Vec<(u16, u32)>,
}

fn be32(b: &[u8], i: usize) -> Option<usize> {
    Some(u32::from_be_bytes(b.get(i..i + 4)?.try_into().ok()?) as usize)
}

/// ANLZ tags by four-char code. File: "PMAI", header len, file len; then tags of
/// (code, header len, tag len), each tag's entries starting after its own header.
fn entries(file: &[u8]) -> HashMap<[u8; 4], &[u8]> {
    let mut out = HashMap::new();
    let Some(mut i) = be32(file, 4) else { return out };
    while let (Some(code), Some(head), Some(len)) = (file.get(i..i + 4), be32(file, i + 4), be32(file, i + 8)) {
        if len < 12 || head > len || i + len > file.len() {
            break;
        }
        out.insert(code.try_into().unwrap(), &file[i + head..i + len]);
        i += len;
    }
    out
}

fn parse(ext: &[u8], dat: &[u8]) -> Waveform {
    let color = entries(ext)
        .get(b"PWV5")
        .map(|e| e.chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect())
        .unwrap_or_default();
    let beats = entries(dat)
        .get(b"PQTZ")
        .map(|e| {
            e.chunks_exact(8)
                .map(|c| (u16::from_be_bytes([c[0], c[1]]), u32::from_be_bytes([c[4], c[5], c[6], c[7]])))
                .collect()
        })
        .unwrap_or_default();
    Waveform { color, beats }
}

/// Waveform for the track at `path` (a deck's file path), from rekordbox's analysis.
#[tauri::command]
pub async fn waveform(path: String) -> Result<Waveform, String> {
    let rb = open_rekordbox().map_err(|e| e.to_string())?;
    let anlz: String = rb
        .query_row(
            "SELECT COALESCE(AnalysisDataPath, '') FROM djmdContent WHERE FolderPath = ?1 LIMIT 1",
            [&path],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if anlz.is_empty() {
        return Err("track not analyzed".into());
    }
    let dat = rb_dir().join("share").join(anlz.trim_start_matches('/'));
    let read = |p: &std::path::Path| std::fs::read(p).map_err(|e| format!("{}: {e}", p.display()));
    Ok(parse(&read(&dat.with_extension("EXT"))?, &read(&dat)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn anlz(tags: &[(&[u8; 4], &[u8])]) -> Vec<u8> {
        let mut body = Vec::new();
        for (code, data) in tags {
            body.extend_from_slice(*code);
            body.extend_from_slice(&12u32.to_be_bytes());
            body.extend_from_slice(&(12 + data.len() as u32).to_be_bytes());
            body.extend_from_slice(data);
        }
        let mut f = b"PMAI".to_vec();
        f.extend_from_slice(&28u32.to_be_bytes());
        f.extend_from_slice(&(28 + body.len() as u32).to_be_bytes());
        f.resize(28, 0);
        f.extend(body);
        f
    }

    #[test]
    fn parses_color_waveform_and_beats() {
        let ext = anlz(&[(b"PPTH", &[0; 4]), (b"PWV5", &[0xE0, 0x7C, 0x00, 0x04])]);
        let dat = anlz(&[(b"PQTZ", &[0, 1, 0x32, 0xC8, 0, 0, 0x01, 0xF4, 0, 2, 0x32, 0xC8, 0, 0, 0x03, 0xE8])]);
        let w = parse(&ext, &dat);
        assert_eq!(w.color, vec![0xE07C, 0x0004]);
        assert_eq!(w.beats, vec![(1, 500), (2, 1000)]);
    }

    #[test]
    fn truncated_files_give_empty_data_instead_of_panicking() {
        let mut ext = anlz(&[(b"PWV5", &[1, 2, 3, 4])]);
        ext.truncate(ext.len() - 2);
        assert_eq!(parse(&ext, b"PMAI"), Waveform { color: vec![], beats: vec![] });
    }

    #[test]
    #[ignore] // needs a real rekordbox install: cargo test -- --ignored
    fn reads_real_waveform() {
        let rb = open_rekordbox().unwrap();
        let path: String = rb
            .query_row("SELECT FolderPath FROM djmdContent WHERE AnalysisDataPath != '' LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let w = tauri::async_runtime::block_on(waveform(path)).unwrap();
        println!("{} waveform entries, {} beats", w.color.len(), w.beats.len());
        assert!(w.color.len() > 1000 && w.beats.len() > 10);
    }
}
