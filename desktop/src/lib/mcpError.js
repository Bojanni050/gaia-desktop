// Why an MCP connection test failed, in the person's language. The shell's own message is the
// source; a recognised cause gets a sentence that says what to change, and the raw text always
// follows so nothing is lost. The shell never echoes header values, so no token ends up here.
const CAUSES = [
  [/extra headers need the shape/i, 'headerShape'],
  [/invalid header name/i, 'headerName'],
  [/invalid value for header/i, 'headerValue'],
  [/HTTP 40[13]\b/i, 'refused'],
  [/HTTP 404\b/i, 'notFound'],
  [/HTTP 5\d\d\b/i, 'serverDown'],
  [/certificate|tls|handshake/i, 'certificate'],
  [/dns error|failed to lookup|no such host/i, 'unknownHost'],
  [/connection refused|actively refused|tcp connect error|error sending request/i, 'unreachable'],
  [/did not answer in time|timed out/i, 'timeout'],
  [/could not launch/i, 'launch'],
  [/invalid JSON reply/i, 'notMcp'],
];

export function mcpTestReason(error, causes) {
  const detail = String((error && error.message) || error || '')
    .replace(/^mcp error: /i, '')
    .trim();
  const hit = CAUSES.find(([pattern]) => pattern.test(detail));
  return { cause: hit ? causes[hit[1]] : '', detail };
}
