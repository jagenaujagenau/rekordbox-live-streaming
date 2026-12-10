//! Set recaps and tracklists the user exports land in ~/Downloads, shown in Finder.
use std::path::{Path, PathBuf};
use tauri::ipc::{InvokeBody, Request};

/// The file name comes from the webview (a set name): keep it a plain name inside the folder.
fn clean_name(name: &str) -> String {
    let s: String = name.chars().map(|c| if c == '/' || c == ':' || c.is_control() { '-' } else { c }).collect();
    let s = s.trim().trim_start_matches('.').to_string();
    if s.is_empty() { "Liveset export".into() } else { s }
}

/// `dir/name`, or `dir/name 2.ext`, `dir/name 3.ext`... so an earlier export is never overwritten.
fn free_path(dir: &Path, name: &str) -> PathBuf {
    let (stem, ext) = name.rsplit_once('.').map_or((name, String::new()), |(s, e)| (s, format!(".{e}")));
    let mut path = dir.join(name);
    for n in 2.. {
        if !path.exists() {
            break;
        }
        path = dir.join(format!("{stem} {n}{ext}"));
    }
    path
}

/// Raw body = file bytes; header `name` = file name. Returns where it was saved.
#[tauri::command]
pub fn save_export(request: Request) -> Result<String, String> {
    let InvokeBody::Raw(bytes) = request.body() else { return Err("expected file bytes".into()) };
    let name = request.headers().get("name").and_then(|v| v.to_str().ok()).ok_or("missing file name")?;
    let name = percent_decode(name);
    let dir = PathBuf::from(std::env::var("HOME").map_err(|e| e.to_string())?).join("Downloads");
    let path = free_path(&dir, &clean_name(&name));
    std::fs::write(&path, bytes).map_err(|e| format!("{}: {e}", path.display()))?;
    let _ = std::process::Command::new("/usr/bin/open").arg("-R").arg(&path).spawn(); // reveal in Finder
    Ok(path.display().to_string())
}

/// Puts text on the macOS clipboard (WebKit only allows that during a real click, which an awaited handler isn't).
#[tauri::command]
pub fn copy_text(text: String) -> Result<(), String> {
    use std::io::Write;
    let mut pb = std::process::Command::new("/usr/bin/pbcopy").stdin(std::process::Stdio::piped()).spawn().map_err(|e| e.to_string())?;
    pb.stdin.take().ok_or("no stdin")?.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
    pb.wait().map_err(|e| e.to_string())?;
    Ok(())
}

/// Headers are ASCII, so the webview sends the name percent-encoded (encodeURIComponent).
fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = b.get(i + 1..i + 3).and_then(|h| std::str::from_utf8(h).ok()).and_then(|h| u8::from_str_radix(h, 16).ok());
        match (b[i], hex) {
            (b'%', Some(v)) => (out.push(v), i += 3),
            (c, _) => (out.push(c), i += 1),
        };
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_stay_inside_the_folder() {
        assert_eq!(clean_name("../../etc/passwd"), "-..-etc-passwd");
        assert_eq!(clean_name("Friday Night · Dec 10.png"), "Friday Night · Dec 10.png");
        assert_eq!(clean_name("  "), "Liveset export");
        assert_eq!(percent_decode("Friday%20Night%20%C2%B7%20Dec%2010.png"), "Friday Night · Dec 10.png");
    }

    #[test]
    fn never_overwrites_an_earlier_export() {
        let dir = std::env::temp_dir().join(format!("liveset-export-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("Set.png"), b"x").unwrap();
        std::fs::write(dir.join("Set 2.png"), b"x").unwrap();
        assert_eq!(free_path(&dir, "Set.png"), dir.join("Set 3.png"));
        assert_eq!(free_path(&dir, "Other.txt"), dir.join("Other.txt"));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
