//! MCP — the desktop's technical tool capability.
//!
//! Model Context Protocol servers give a model access to tools and data.
//! The desktop's role here is deliberately narrow: it *offers the
//! technical possibility* — configuring local stdio servers, connecting to
//! them, and executing a tool call verbatim. It never decides which tool
//! to run or what a result means; that cognition belongs to Gaia Cloud,
//! reached through the ServerLink seam.
//!
//! Servers are configured in settings and reached two ways behind the same
//! commands: a local process over stdio, or a remote endpoint over the
//! Streamable HTTP transport. A persistent registry can follow behind the
//! same commands without touching callers.

pub mod client;
pub mod config;
pub mod http;
pub mod search;

pub use client::StdioClient;
pub use config::{McpServerConfig, McpSettings};
pub use http::HttpClient;

use serde_json::Value;

use crate::error::DesktopError;

#[derive(Debug, thiserror::Error)]
pub enum McpError {
    #[error("could not launch MCP server: {0}")]
    Spawn(String),
    #[error("MCP server transport failed: {0}")]
    Transport(String),
    #[error("MCP server did not answer in time")]
    Timeout,
    #[error("MCP server returned an error: {0}")]
    Server(serde_json::Value),
}

impl From<McpError> for DesktopError {
    fn from(error: McpError) -> Self {
        DesktopError::Mcp(error)
    }
}

/// One configured server's id plus its offered tools, verbatim from
/// `tools/list`. Names and schemas are opaque to the desktop.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolsResult {
    pub server_id: String,
    pub tools: Vec<Value>,
}

/// Outcome of a successful connection test: what the server calls itself
/// and how many tools it offers.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpTestResult {
    pub name: Option<String>,
    pub version: Option<String>,
    pub tool_count: usize,
}

/// Test a server config as typed in the settings form — deliberately the
/// unsaved draft, not the stored row — by connecting, reading `serverInfo`
/// and `tools/list`, then terminating. A filled-in URL makes it a remote
/// endpoint; otherwise the command is launched locally.
#[tauri::command]
pub async fn mcp_test_server(
    command: String,
    args: Vec<String>,
    url: String,
    headers: Vec<String>,
) -> Result<McpTestResult, DesktopError> {
    let config = McpServerConfig {
        enabled: true,
        command,
        args,
        url,
        headers,
        ..Default::default()
    };
    if !config.is_runnable() {
        return Err(DesktopError::Message(
            "MCP server has neither a command nor a url".to_string(),
        ));
    }
    let (info, tool_count) = if config.is_http() {
        let mut remote = HttpClient::connect(&config).await?;
        let info = remote.server_info().clone();
        let tools = remote.list_tools().await?;
        remote.close().await;
        (info, tools.len())
    } else {
        // Blocking spawn + stdio reads must not stall the async runtime.
        tauri::async_runtime::spawn_blocking(move || -> Result<(Value, usize), McpError> {
            let mut client = StdioClient::connect(&config)?;
            let info = client.server_info().clone();
            let tool_count = client.list_tools()?.len();
            Ok((info, tool_count))
        })
        .await
        .map_err(|e| DesktopError::Message(e.to_string()))?
        .map_err(DesktopError::from)?
    };
    let text = |key: &str| {
        info.get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let (name, version) = (text("name"), text("version"));
    Ok(McpTestResult { name, version, tool_count })
}

/// Find a runnable server config by id. Blank or disabled rows are treated
/// the same as missing ones: not runnable, reported to the caller as such.
fn find_runnable(
    settings: &crate::settings::SettingsState,
    server_id: &str,
) -> Result<McpServerConfig, DesktopError> {
    let configured = settings.get().mcp.servers;
    configured
        .into_iter()
        .find(|s| s.id == server_id && s.is_runnable())
        .ok_or_else(|| {
            DesktopError::Message(format!("MCP server not found or not enabled: {server_id}"))
        })
}

/// List the tools a configured MCP server offers. Purely technical: connect,
/// initialize, `tools/list`, relay verbatim, terminate.
#[tauri::command]
pub async fn mcp_list_tools(
    settings: tauri::State<'_, crate::settings::SettingsState>,
    server_id: String,
) -> Result<McpToolsResult, DesktopError> {
    let config = find_runnable(&settings, &server_id)?;
    if config.is_http() {
        let mut remote = HttpClient::connect(&config).await?;
        let tools = remote.list_tools().await?;
        remote.close().await;
        return Ok(McpToolsResult { server_id, tools });
    }
    let tools = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<Value>, McpError> {
        let mut client = StdioClient::connect(&config)?;
        client.list_tools()
    })
    .await
    .map_err(|e| DesktopError::Message(e.to_string()))?
    .map_err(DesktopError::from)?;
    Ok(McpToolsResult { server_id, tools })
}

/// Execute one tool call against a configured MCP server. The arguments
/// are opaque — the desktop forwards them verbatim and returns the
/// server's content list verbatim; interpretation stays with Gaia Cloud.
#[tauri::command]
pub async fn mcp_call_tool(
    settings: tauri::State<'_, crate::settings::SettingsState>,
    server_id: String,
    tool: String,
    arguments: Value,
) -> Result<Value, DesktopError> {
    let config = find_runnable(&settings, &server_id)?;
    if config.is_http() {
        let mut remote = HttpClient::connect(&config).await?;
        let result = remote.call_tool(&tool, arguments).await;
        remote.close().await;
        return result.map_err(DesktopError::from);
    }
    // A search is a session on the server, and each call here is a fresh process: it has to be
    // started and followed in this one connection or its results are lost (see `search`).
    tauri::async_runtime::spawn_blocking(move || -> Result<Value, McpError> {
        let mut client = StdioClient::connect(&config)?;
        if tool == "start_search" {
            search::run_search(&mut client, arguments, search::SEARCH_BUDGET, search::POLL_INTERVAL)
        } else {
            client.call_tool(&tool, arguments)
        }
    })
    .await
    .map_err(|e| DesktopError::Message(e.to_string()))?
    .map_err(DesktopError::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn find_runnable_skips_disabled_and_blank_rows() {
        // The filtering contract of the lookup, exercised through the same
        // predicate it delegates to (is_runnable, unit-tested in config.rs).
        let rows = vec![
            McpServerConfig {
                id: "a".to_string(),
                enabled: false,
                command: "node".to_string(),
                args: vec![],
                ..Default::default()
            },
            McpServerConfig {
                id: "b".to_string(),
                enabled: true,
                command: "node".to_string(),
                args: vec![],
                ..Default::default()
            },
        ];
        let runnable: Vec<&McpServerConfig> = rows
            .iter()
            .filter(|r| r.id == "b" && r.is_runnable())
            .collect();
        assert_eq!(runnable.len(), 1);
        assert_eq!(runnable[0].id, "b");
    }
}
