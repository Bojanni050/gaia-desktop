//! MCP server configuration — this device's locally configured tool servers.
//!
//! Pure configuration, no behaviour: the settings UI edits these entries,
//! the client module spawns them. What a tool *means* is never decided
//! here — Gaia Cloud owns that.

use serde::{Deserialize, Serialize};

/// The MCP slice of the desktop's settings.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct McpSettings {
    pub servers: Vec<McpServerConfig>,
}

/// One configured MCP server: either a local process launched over stdio,
/// or a remote endpoint reached over the Streamable HTTP transport.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct McpServerConfig {
    pub id: String,
    /// Display name; filled from the server's own `serverInfo.name` after a
    /// successful test. Purely cosmetic — lookups always use `id`.
    pub name: String,
    pub enabled: bool,
    pub command: String,
    pub args: Vec<String>,
    /// Remote MCP endpoint, e.g. `https://host:8444/mcp`. One entry carries
    /// exactly one transport: a non-empty URL wins over command/args.
    pub url: String,
    /// Extra HTTP headers for the remote endpoint, one `Name: value` per
    /// entry. Kept as typed so the settings form round-trips verbatim.
    pub headers: Vec<String>,
    /// The person's own switch: let Gaia call this server's tools without
    /// asking first. Off by default — every call is confirmed unless this is on.
    pub auto: bool,
}

impl McpServerConfig {
    /// Whether this row points at a remote endpoint instead of a local process.
    pub fn is_http(&self) -> bool {
        !self.url.trim().is_empty()
    }

    /// Whether the client may use this server: enabled, and either a command
    /// (stdio) or a URL (Streamable HTTP). Disabled or blank rows are simply
    /// skipped, never an error.
    pub fn is_runnable(&self) -> bool {
        self.enabled && (!self.command.trim().is_empty() || self.is_http())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runnable_requires_enabled_and_a_command() {
        let base = || McpServerConfig {
            id: "s".to_string(),
            enabled: true,
            command: "npx".to_string(),
            args: vec!["-y".to_string()],
            ..Default::default()
        };
        assert!(base().is_runnable());
        assert!(!{ let mut s = base(); s.enabled = false; s }.is_runnable());
        assert!(!{ let mut s = base(); s.command = "  ".to_string(); s }.is_runnable());
    }

    #[test]
    fn a_row_without_auto_still_loads_and_auto_round_trips() {
        // Settings files written before the switch existed must keep working, and default to asking.
        let old: McpServerConfig =
            serde_json::from_str(r#"{"id":"s","enabled":true,"command":"npx"}"#).unwrap();
        assert!(!old.auto);
        let json = serde_json::to_string(&McpServerConfig { auto: true, ..old }).unwrap();
        assert!(json.contains("\"auto\":true"));
    }

    #[test]
    fn a_url_alone_is_runnable_and_means_http() {
        let mut url_only = McpServerConfig {
            id: "remote".to_string(),
            enabled: true,
            url: "https://strato.example.ts.net:8444/mcp".to_string(),
            ..Default::default()
        };
        assert!(url_only.is_http());
        assert!(url_only.is_runnable());

        url_only.enabled = false;
        assert!(!url_only.is_runnable());

        // A stdio row is never mistaken for a remote one.
        let stdio = McpServerConfig {
            id: "local".to_string(),
            enabled: true,
            command: "npx".to_string(),
            args: vec!["-y".to_string()],
            ..Default::default()
        };
        assert!(!stdio.is_http());
        assert!(stdio.is_runnable());
    }
}
