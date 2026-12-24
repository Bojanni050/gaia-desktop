//! Streamable HTTP transport — remote MCP servers behind a URL.
//!
//! Same posture as the stdio client: a *capability*, never a cognition. Each
//! JSON-RPC message is one POST to the configured endpoint, as the MCP
//! Streamable HTTP transport prescribes; the reply may be a single JSON object
//! or an SSE stream, and both are read here. A session id handed out during
//! `initialize` is echoed on later requests (revisions before 2026-07-28) and
//! released best-effort at the end. Byte relaying only — the desktop never
//! decides what a tool call means.

use std::time::Duration;

use reqwest::header::{HeaderMap, HeaderName, HeaderValue, ACCEPT, CONTENT_TYPE};
use serde_json::{json, Value};

use super::config::McpServerConfig;
use super::McpError;

/// How long any single request may wait for its reply.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
/// How long the endpoint gets to complete `initialize`.
const INIT_TIMEOUT: Duration = Duration::from_secs(15);
/// The revision this client speaks. An older server answers with its own, and
/// that answer is used for the requests that follow.
const PROTOCOL_VERSION: &str = "2025-06-18";
const SESSION_HEADER: &str = "Mcp-Session-Id";
const ACCEPT_BOTH: &str = "application/json, text/event-stream";

/// A connected remote MCP endpoint. Unlike a stdio server there is no process
/// to kill; only the protocol session may need releasing.
pub struct HttpClient {
    client: reqwest::Client,
    url: String,
    /// Headers the person configured for this endpoint (auth, mostly).
    headers: HeaderMap,
    session_id: Option<String>,
    protocol_version: String,
    /// Protocol headers belong on the requests *after* `initialize`.
    initialized: bool,
    next_id: u64,
    server_info: Value,
}

impl HttpClient {
    /// Perform MCP `initialize` against the configured endpoint and remember
    /// what it calls itself plus the session it handed out.
    pub async fn connect(config: &McpServerConfig) -> Result<Self, McpError> {
        let client = reqwest::Client::builder()
            .timeout(REQUEST_TIMEOUT)
            .build()
            .map_err(|e| McpError::Transport(e.to_string()))?;
        let mut remote = Self {
            client,
            url: config.url.trim().to_string(),
            headers: parse_headers(&config.headers)?,
            session_id: None,
            protocol_version: PROTOCOL_VERSION.to_string(),
            initialized: false,
            next_id: 0,
            server_info: Value::Null,
        };
        let init = remote
            .request(
                "initialize",
                json!({
                    "protocolVersion": PROTOCOL_VERSION,
                    "capabilities": {},
                    "clientInfo": { "name": "gaia-desktop", "version": "0.2.1" },
                }),
                INIT_TIMEOUT,
            )
            .await?;
        remote.server_info = init.get("serverInfo").cloned().unwrap_or(Value::Null);
        // An older server negotiates down; speak the revision it accepted.
        if let Some(version) = init.get("protocolVersion").and_then(Value::as_str) {
            if !version.trim().is_empty() {
                remote.protocol_version = version.trim().to_string();
            }
        }
        remote.notify("notifications/initialized", json!({})).await?;
        Ok(remote)
    }

    /// The server's self-reported `serverInfo` (name, version), verbatim.
    pub fn server_info(&self) -> &Value {
        &self.server_info
    }

    /// `tools/list` — the server's tools, verbatim.
    pub async fn list_tools(&mut self) -> Result<Vec<Value>, McpError> {
        let result = self.request("tools/list", json!({}), REQUEST_TIMEOUT).await?;
        Ok(match result.get("tools") {
            Some(Value::Array(tools)) => tools.clone(),
            _ => Vec::new(),
        })
    }

    /// `tools/call` — execute one tool with opaque arguments, verbatim.
    pub async fn call_tool(&mut self, name: &str, arguments: Value) -> Result<Value, McpError> {
        self.request(
            "tools/call",
            json!({ "name": name, "arguments": arguments }),
            REQUEST_TIMEOUT,
        )
        .await
    }

    /// Release the protocol session, best effort. Servers without sessions
    /// (and servers that ignore DELETE) simply get nothing to do.
    pub async fn close(&self) {
        let Some(session) = &self.session_id else {
            return;
        };
        let mut headers = self.headers.clone();
        if let Ok(value) = HeaderValue::from_str(session) {
            headers.insert(SESSION_HEADER, value);
        }
        let _ = self
            .client
            .delete(self.url.as_str())
            .headers(headers)
            .timeout(Duration::from_secs(5))
            .send()
            .await;
    }

    fn allocate_id(&mut self) -> u64 {
        self.next_id += 1;
        self.next_id
    }

    /// Send one JSON-RPC request and read the matching reply, which may arrive
    /// as a JSON body or in an SSE stream.
    async fn request(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, McpError> {
        let id = self.allocate_id();
        let frame = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        let response = self.post(&frame, method, None, timeout).await?;
        // The session is announced on the `initialize` reply.
        if let Some(session) = response
            .headers()
            .get(SESSION_HEADER)
            .and_then(|value| value.to_str().ok())
            .map(str::trim)
            .filter(|session| !session.is_empty())
        {
            self.session_id = Some(session.to_string());
        }
        self.initialized = true;
        read_frame(response, id, timeout).await
    }

    /// Send one JSON-RPC notification. The transport answers `202 Accepted`
    /// with no body; anything else is a failure.
    async fn notify(&mut self, method: &str, params: Value) -> Result<(), McpError> {
        let frame = json!({ "jsonrpc": "2.0", "method": method, "params": params });
        self.post(&frame, method, None, REQUEST_TIMEOUT).await?;
        Ok(())
    }

    async fn post(
        &self,
        frame: &Value,
        method: &str,
        name: Option<&str>,
        timeout: Duration,
    ) -> Result<reqwest::Response, McpError> {
        // Reserved headers are inserted last so a configured extra header can
        // never break the transport framing.
        let mut headers = self.headers.clone();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        headers.insert(ACCEPT, HeaderValue::from_static(ACCEPT_BOTH));
        if self.initialized {
            if let Ok(value) = HeaderValue::from_str(&self.protocol_version) {
                headers.insert("mcp-protocol-version", value);
            }
            if let Some(session) = &self.session_id {
                if let Ok(value) = HeaderValue::from_str(session) {
                    headers.insert(SESSION_HEADER, value);
                }
            }
        }
        if let Ok(value) = HeaderValue::from_str(method) {
            headers.insert("mcp-method", value);
        }
        if let Some(name) = name {
            if let Ok(value) = HeaderValue::from_str(name) {
                headers.insert("mcp-name", value);
            }
        }

        let response = self
            .client
            .post(self.url.as_str())
            .headers(headers)
            .timeout(timeout)
            .json(frame)
            .send()
            .await
            .map_err(|e| McpError::Transport(with_causes(&e)))?;

        let status = response.status();
        if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
            return Err(McpError::Transport(format!(
                "the endpoint refused this device (HTTP {}); an Authorization header may be needed",
                status.as_u16()
            )));
        }
        if !status.is_success() {
            return Err(McpError::Transport(format!("HTTP {}", status.as_u16())));
        }
        Ok(response)
    }
}

/// reqwest's own message stops at "error sending request"; the reason (DNS,
/// refused, certificate) sits in the source chain.
fn with_causes(error: &dyn std::error::Error) -> String {
    let mut text = error.to_string();
    let mut source = error.source();
    while let Some(cause) = source {
        text.push_str(": ");
        text.push_str(&cause.to_string());
        source = cause.source();
    }
    text
}

/// Read one reply: a plain JSON body, or an SSE stream carrying the matching
/// JSON-RPC frame. The timeout bounds the wait for the frame, not the whole
/// stream, so a server that keeps its stream open cannot stall a tool call.
async fn read_frame(
    mut response: reqwest::Response,
    id: u64,
    timeout: Duration,
) -> Result<Value, McpError> {
    let is_sse = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.contains("text/event-stream"))
        .unwrap_or(false);

    if !is_sse {
        let text = tokio::time::timeout(timeout, response.text())
            .await
            .map_err(|_| McpError::Timeout)?
            .map_err(|e| McpError::Transport(e.to_string()))?;
        let frame: Value = serde_json::from_str(text.trim())
            .map_err(|e| McpError::Transport(format!("invalid JSON reply: {e}")))?;
        return answer_from(frame);
    }

    let mut buffer: Vec<u8> = Vec::new();
    loop {
        let chunk = tokio::time::timeout(timeout, response.chunk())
            .await
            .map_err(|_| McpError::Timeout)?
            .map_err(|e| McpError::Transport(e.to_string()))?;
        let Some(chunk) = chunk else {
            return Err(McpError::Transport(
                "the server closed the stream without answering".to_string(),
            ));
        };
        // Raw CR is not valid inside an SSE data payload (JSON escapes it), so
        // dropping it makes both CRLF and LF servers parse the same way.
        buffer.extend(chunk.iter().copied().filter(|byte| *byte != b'\r'));
        while let Some(position) = buffer.windows(2).position(|pair| pair == b"\n\n") {
            let block: Vec<u8> = buffer.drain(..position + 2).collect();
            let Some(data) = sse_data(&String::from_utf8_lossy(&block)) else {
                continue;
            };
            let Ok(frame) = serde_json::from_str::<Value>(&data) else {
                continue;
            };
            if frame.get("id").and_then(Value::as_u64) == Some(id) {
                return answer_from(frame);
            }
        }
    }
}

/// The `data:` payload of one SSE event, its lines joined by newlines.
/// Comments and other fields are ignored.
fn sse_data(block: &str) -> Option<String> {
    let lines: Vec<&str> = block
        .lines()
        .filter_map(|line| line.strip_prefix("data:"))
        .map(|rest| rest.strip_prefix(' ').unwrap_or(rest))
        .collect();
    if lines.is_empty() {
        None
    } else {
        Some(lines.join("\n"))
    }
}

/// Turn one JSON-RPC reply into its result, or the server's error.
fn answer_from(frame: Value) -> Result<Value, McpError> {
    if let Some(error) = frame.get("error") {
        return Err(McpError::Server(error.clone()));
    }
    Ok(frame.get("result").cloned().unwrap_or_else(|| json!({})))
}

/// Parse the `Name: value` lines from the settings form. Values are never
/// echoed in errors — a line may hold a token.
fn parse_headers(lines: &[String]) -> Result<HeaderMap, McpError> {
    let mut headers = HeaderMap::new();
    for line in lines {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let (name, value) = line.split_once(':').ok_or_else(|| {
            McpError::Transport("extra headers need the shape `Name: value`".to_string())
        })?;
        let name = HeaderName::from_bytes(name.trim().as_bytes())
            .map_err(|_| McpError::Transport("invalid header name".to_string()))?;
        let value = HeaderValue::from_str(value.trim()).map_err(|_| {
            McpError::Transport(format!("invalid value for header {}", name.as_str()))
        })?;
        headers.insert(name, value);
    }
    Ok(headers)
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader};
    use std::process::{Command, Stdio};

    use super::*;

    /// A tiny remote MCP endpoint as the test double: it answers `initialize`
    /// (announcing a session and demanding the configured auth header), replies
    /// `tools/list` over SSE and `tools/call` over plain JSON, so both reply
    /// shapes are exercised. It prints its own port on the first stdout line.
    const SERVER_SCRIPT: &str = r#"
const http = require('http');
const server = http.createServer((req, res) => {
  if (req.headers['authorization'] !== 'Bearer test') {
    res.writeHead(401).end();
    return;
  }
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    if (req.method === 'DELETE') {
      res.writeHead(202).end();
      return;
    }
    const frame = JSON.parse(body || '{}');
    const json = (result) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }));
    };
    if (frame.method === 'initialize') {
      res.setHeader('Mcp-Session-Id', 'session-1');
      json({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'remote-echo', version: '1.0' } });
    } else if (frame.method === 'notifications/initialized') {
      res.writeHead(202).end();
    } else if (frame.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: { tools: [{ name: 'echo' }] } }) + '\n\n');
      res.end();
    } else if (frame.method === 'tools/call') {
      json({ content: [{ type: 'text', text: JSON.stringify(frame.params.arguments) }] });
    } else {
      res.writeHead(400).end();
    }
  });
});
server.listen(0, '127.0.0.1', () => console.log(server.address().port));
"#;

    #[tokio::test]
    async fn http_round_trip_lists_and_calls_tools() {
        let mut child = Command::new("node")
            .args(["-e", SERVER_SCRIPT])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("node must be available for this test double");
        let stdout = child.stdout.take().expect("piped stdout");
        let mut port = String::new();
        BufReader::new(stdout)
            .read_line(&mut port)
            .expect("the double announces its port");

        let config = McpServerConfig {
            id: "remote".to_string(),
            enabled: true,
            url: format!("http://127.0.0.1:{}/mcp", port.trim()),
            headers: vec!["Authorization: Bearer test".to_string()],
            ..Default::default()
        };

        let mut client = HttpClient::connect(&config)
            .await
            .expect("initialize must succeed");
        assert_eq!(client.server_info()["name"], "remote-echo");
        assert_eq!(client.session_id.as_deref(), Some("session-1"));

        let tools = client.list_tools().await.expect("tools/list must succeed");
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0]["name"], "echo");

        let result = client
            .call_tool("echo", json!({ "message": "hallo" }))
            .await
            .expect("tools/call must succeed");
        assert_eq!(
            result["content"][0]["text"],
            json!({ "message": "hallo" }).to_string()
        );

        let _ = child.kill();
        let _ = child.wait();
    }

    #[tokio::test]
    async fn a_missing_auth_header_surfaces_as_a_transport_error() {
        let mut child = Command::new("node")
            .args(["-e", SERVER_SCRIPT])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("node must be available for this test double");
        let stdout = child.stdout.take().expect("piped stdout");
        let mut port = String::new();
        BufReader::new(stdout)
            .read_line(&mut port)
            .expect("the double announces its port");

        let config = McpServerConfig {
            id: "remote".to_string(),
            enabled: true,
            url: format!("http://127.0.0.1:{}/mcp", port.trim()),
            ..Default::default()
        };
        let error = HttpClient::connect(&config)
            .await
            .err()
            .expect("a 401 must fail the connection");
        assert!(matches!(error, McpError::Transport(_)));

        let _ = child.kill();
        let _ = child.wait();
    }

    #[test]
    fn headers_are_parsed_and_blank_and_comment_lines_skipped() {
        let headers = parse_headers(&[
            "Authorization: Bearer abc".to_string(),
            String::new(),
            "   # a note  ".to_string(),
            "X-Team:  gaia ".to_string(),
        ])
        .expect("valid lines");
        assert_eq!(headers.get("authorization").unwrap(), "Bearer abc");
        assert_eq!(headers.get("x-team").unwrap(), "gaia");
    }

    #[test]
    fn a_header_without_a_colon_is_refused() {
        assert!(parse_headers(&["Authorization Bearer abc".to_string()]).is_err());
    }

    #[test]
    fn sse_events_yield_their_data_lines() {
        let block = "event: message\ndata: {\"id\":1,\nid: 9\ndata: \"result\":{}}\n\n";
        assert_eq!(
            sse_data(block).as_deref(),
            Some("{\"id\":1,\n\"result\":{}}")
        );
        assert_eq!(sse_data(": keep-alive\n\n"), None);
    }

    #[test]
    fn a_json_rpc_error_becomes_a_server_error() {
        let error = answer_from(json!({ "id": 1, "error": { "code": -32601 } }))
            .expect_err("must refuse");
        assert!(matches!(error, McpError::Server(value) if value["code"] == -32601));
        assert_eq!(
            answer_from(json!({ "id": 1, "result": { "ok": true } })).unwrap()["ok"],
            true
        );
    }
}
