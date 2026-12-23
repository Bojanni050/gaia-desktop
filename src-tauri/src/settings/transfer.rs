//! Settings export and import — moving this device's configuration to a file
//! and back.
//!
//! Two rules keep the file safe to carry around and safe to read back:
//!
//! * Secrets (the server token, MCP header values, URL credentials and query
//!   strings) are left out unless the person asks for them. Command arguments
//!   are kept as typed: there is no telling which of them is a secret.
//! * Importing only fills the settings form. Nothing is persisted or run until
//!   the person saves, and a secret already on this device is only carried over
//!   to the same destination it belongs to.

use serde::{Deserialize, Serialize};

use super::Settings;
use crate::error::DesktopError;
use crate::mcp::McpServerConfig;

const FORMAT_VERSION: u32 = 1;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SettingsFile {
    gaia_desktop_settings: u32,
    settings: Settings,
}

/// The URL without user info and query string; anything unparsable stays as is.
fn bare_url(raw: &str) -> String {
    match url::Url::parse(raw.trim()) {
        Ok(mut parsed) if parsed.query().is_some() || !parsed.username().is_empty() || parsed.password().is_some() => {
            parsed.set_query(None);
            let _ = parsed.set_username("");
            let _ = parsed.set_password(None);
            parsed.to_string()
        }
        _ => raw.to_string(),
    }
}

/// `Name: value` → `Name:`. A line without a colon may be a bare token, so it goes entirely.
fn bare_header(line: &str) -> Option<String> {
    line.split_once(':').map(|(name, _)| format!("{}:", name.trim()))
}

fn without_secrets(mut settings: Settings) -> Settings {
    settings.server.auth_token = None;
    for server in &mut settings.mcp.servers {
        server.url = bare_url(&server.url);
        server.headers = server.headers.iter().filter_map(|h| bare_header(h)).collect();
    }
    settings
}

fn export_text(settings: Settings, include_secrets: bool) -> Result<String, String> {
    let settings = if include_secrets { settings } else { without_secrets(settings) };
    serde_json::to_string_pretty(&SettingsFile { gaia_desktop_settings: FORMAT_VERSION, settings })
        .map_err(|e| e.to_string())
}

/// Gives an imported server back the secrets this device already holds for it.
fn restore_server(imported: &mut McpServerConfig, current: &McpServerConfig) {
    if bare_url(&current.url) == imported.url {
        imported.url = current.url.clone();
    }
    if imported.url != current.url || imported.command != current.command {
        return;
    }
    for header in &mut imported.headers {
        let Some((name, value)) = header.split_once(':') else { continue };
        if !value.trim().is_empty() {
            continue;
        }
        let known = current.headers.iter().find(|h| {
            h.split_once(':').is_some_and(|(n, _)| n.trim().eq_ignore_ascii_case(name.trim()))
        });
        if let Some(known) = known {
            *header = known.clone();
        }
    }
}

fn import_text(raw: &str, current: &Settings) -> Result<Settings, String> {
    // Notepad saves UTF-8 with a byte-order mark, which the JSON parser refuses.
    let file: SettingsFile =
        serde_json::from_str(raw.trim_start_matches('\u{feff}')).map_err(|e| e.to_string())?;
    if file.gaia_desktop_settings != FORMAT_VERSION {
        return Err(format!("unsupported settings file version {}", file.gaia_desktop_settings));
    }
    let mut settings = file.settings;

    if settings.server.auth_token.is_none() && settings.server.base_url == current.server.base_url {
        settings.server.auth_token = current.server.auth_token.clone();
    }
    for server in &mut settings.mcp.servers {
        if let Some(known) = current.mcp.servers.iter().find(|s| s.id == server.id) {
            restore_server(server, known);
        }
    }
    // The recorded wake word lives on this device, not in the file.
    settings.voice.wake_enrolled = current.voice.wake_enrolled;
    settings.voice.wake_word_enabled &= current.voice.wake_enrolled;
    Ok(settings)
}

#[tauri::command]
pub async fn settings_export(
    path: String,
    settings: Settings,
    include_secrets: bool,
) -> Result<(), DesktopError> {
    let text = export_text(settings, include_secrets).map_err(DesktopError::Message)?;
    tokio::fs::write(&path, text)
        .await
        .map_err(|e| DesktopError::Message(format!("could not write file: {e}")))
}

/// Reads an exported file and returns the settings to show in the form.
#[tauri::command]
pub async fn settings_import(path: String, current: Settings) -> Result<Settings, DesktopError> {
    let raw = tokio::fs::read_to_string(&path)
        .await
        .map_err(|e| DesktopError::Message(format!("could not read file: {e}")))?;
    import_text(&raw, &current)
        .map_err(|e| DesktopError::Message(format!("not a Gaia Desktop settings file: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Settings {
        let mut settings = Settings::default();
        settings.server.base_url = Some("http://gaia.local:8891".into());
        settings.server.auth_token = Some("server-secret".into());
        settings.mcp.servers = vec![McpServerConfig {
            id: "mcp-1".into(),
            name: "Composio".into(),
            enabled: true,
            url: "https://example.test/mcp?key=url-secret".into(),
            headers: vec!["x-api-key: header-secret".into(), "bare-secret".into()],
            ..Default::default()
        }];
        settings
    }

    #[test]
    fn an_export_without_secrets_holds_none() {
        let text = export_text(sample(), false).unwrap();
        assert!(!text.contains("secret"), "{text}");
        assert!(text.contains("x-api-key:") && text.contains("Composio"));
    }

    #[test]
    fn an_export_with_secrets_round_trips() {
        let text = export_text(sample(), true).unwrap();
        let back = import_text(&format!("\u{feff}{text}"), &Settings::default()).unwrap();
        assert_eq!(back.server.auth_token.as_deref(), Some("server-secret"));
        assert_eq!(back.mcp.servers, sample().mcp.servers);
    }

    #[test]
    fn importing_keeps_the_secrets_this_device_has_for_the_same_destination() {
        let text = export_text(sample(), false).unwrap();
        let back = import_text(&text, &sample()).unwrap();
        assert_eq!(back.server.auth_token.as_deref(), Some("server-secret"));
        assert_eq!(back.mcp.servers[0].url, sample().mcp.servers[0].url);
        assert_eq!(back.mcp.servers[0].headers, vec!["x-api-key: header-secret".to_string()]);
    }

    #[test]
    fn a_file_pointing_elsewhere_gets_no_secrets() {
        let mut elsewhere = sample();
        elsewhere.server.base_url = Some("http://elsewhere.test".into());
        elsewhere.mcp.servers[0].url = "https://elsewhere.test/mcp".into();
        let text = export_text(elsewhere, false).unwrap();
        let back = import_text(&text, &sample()).unwrap();
        assert_eq!(back.server.auth_token, None);
        assert_eq!(back.mcp.servers[0].headers, vec!["x-api-key:".to_string()]);
    }

    #[test]
    fn any_other_json_is_refused() {
        assert!(import_text("{}", &Settings::default()).is_err());
        assert!(import_text(r#"{"gaiaDesktopSettings":2,"settings":{}}"#, &Settings::default()).is_err());
    }
}
