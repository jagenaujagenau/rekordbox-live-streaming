//! The DJ controller plugged in over USB, named as the device reports itself (e.g. "DDJ-FLX4").

// Pioneer DJ / AlphaTheta, Pioneer, Native Instruments, inMusic (Denon DJ, Numark, Rane), Reloop, Hercules, Allen & Heath
const DJ_VENDORS: &[u32] = &[0x2b73, 0x08e4, 0x17cc, 0x15e4, 0x200c, 0x06f8, 0x22f0];
const DJ_NAMES: &[&str] = &["DDJ", "XDJ", "CDJ", "DJM", "Kontrol", "Traktor", "Mixtrack", "Prime", "DJControl"];

fn prop<'a>(device: &'a str, key: &str) -> Option<&'a str> {
    let at = device.find(&format!("\"{key}\" = "))? + key.len() + 5;
    Some(device[at..].lines().next()?.trim().trim_matches('"'))
}

/// First DJ device in `ioreg -p IOUSB -l` output, by vendor id or a controller-style product name.
fn parse(ioreg: &str) -> Option<String> {
    ioreg.split("+-o ").find_map(|device| {
        let name = prop(device, "USB Product Name")?;
        let vendor: u32 = prop(device, "idVendor").and_then(|v| v.parse().ok()).unwrap_or(0);
        (DJ_VENDORS.contains(&vendor) || DJ_NAMES.iter().any(|n| name.contains(n))).then(|| name.to_string())
    })
}

// shortcut: spawns ioreg on each call (the UI asks every few seconds); switch to IOKit notifications if that ever shows up in CPU.
#[tauri::command]
pub async fn controller() -> Option<String> {
    let out = std::process::Command::new("/usr/sbin/ioreg").args(["-p", "IOUSB", "-l", "-w0"]).output().ok()?;
    parse(&String::from_utf8_lossy(&out.stdout))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"+-o Root  <class IORegistryEntry, id 0x100000100, retain 30>
  +-o USB2.0 Hub@01100000  <class IOUSBHostDevice, id 0x100001234, registered>
  | {
  |   "USB Product Name" = "USB2.0 Hub"
  |   "idVendor" = 8457
  | }
  | +-o DDJ-FLX4@01110000  <class IOUSBHostDevice, id 0x100005678, registered>
  |   {
  |     "USB Product Name" = "DDJ-FLX4"
  |     "USB Vendor Name" = "AlphaTheta Corporation"
  |     "idVendor" = 11123
  |   }
"#;

    #[test]
    fn finds_controller_by_vendor() {
        assert_eq!(parse(SAMPLE).as_deref(), Some("DDJ-FLX4"));
    }

    #[test]
    fn finds_controller_by_name_from_unknown_vendor() {
        let s = SAMPLE.replace("11123", "1").replace("DDJ-FLX4", "Traktor Kontrol S2");
        assert_eq!(parse(&s).as_deref(), Some("Traktor Kontrol S2"));
    }

    #[test]
    fn ignores_non_dj_devices() {
        let hub_only = SAMPLE.split("| +-o DDJ").next().unwrap();
        assert_eq!(parse(hub_only), None);
    }

    #[test]
    #[ignore] // prints what's plugged in right now: cargo test -- --ignored --nocapture
    fn reads_real_usb_tree() {
        println!("controller: {:?}", tauri::async_runtime::block_on(controller()));
    }
}
