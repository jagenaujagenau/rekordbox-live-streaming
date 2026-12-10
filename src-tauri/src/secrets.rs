//! The CouchDB password lives in the macOS Keychain, never in the webview's storage.
use security_framework::passwords::{delete_generic_password, get_generic_password, set_generic_password};

const SERVICE: &str = "com.liveset.trackname.couchdb";
const NOT_FOUND: i32 = -25300; // errSecItemNotFound

/// Stores the password for `account` (the sync server's "user@host"); an empty password removes it.
#[tauri::command]
pub fn save_password(account: String, password: String) -> Result<(), String> {
    if password.is_empty() {
        return match delete_generic_password(SERVICE, &account) {
            Err(e) if e.code() != NOT_FOUND => Err(e.to_string()),
            _ => Ok(()),
        };
    }
    set_generic_password(SERVICE, &account, password.as_bytes()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn load_password(account: String) -> Result<Option<String>, String> {
    match get_generic_password(SERVICE, &account) {
        Ok(bytes) => String::from_utf8(bytes).map(Some).map_err(|e| e.to_string()),
        Err(e) if e.code() == NOT_FOUND => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore] // touches the real login Keychain: cargo test -- --ignored
    fn round_trips_through_the_keychain() {
        let account = format!("test-{}@liveset.invalid", std::process::id());
        save_password(account.clone(), "s3cret".into()).unwrap();
        assert_eq!(load_password(account.clone()).unwrap().as_deref(), Some("s3cret"));
        save_password(account.clone(), String::new()).unwrap();
        assert_eq!(load_password(account).unwrap(), None);
    }
}
