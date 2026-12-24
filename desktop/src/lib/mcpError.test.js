import { describe, expect, it } from 'vitest';
import { mcpTestReason } from './mcpError.js';

const causes = { headerShape: 'shape', refused: 'refused', unreachable: 'unreachable' };

describe('mcpTestReason', () => {
  it('names a header without a colon and keeps the raw text', () => {
    const error = { kind: 'mcp', message: 'mcp error: MCP server transport failed: extra headers need the shape `Name: value`' };
    expect(mcpTestReason(error, causes)).toEqual({
      cause: 'shape',
      detail: 'MCP server transport failed: extra headers need the shape `Name: value`',
    });
  });

  it('recognises a refused device', () => {
    const error = { message: 'mcp error: MCP server transport failed: the endpoint refused this device (HTTP 401); …' };
    expect(mcpTestReason(error, causes).cause).toBe('refused');
  });

  it('passes an unknown failure through untouched', () => {
    expect(mcpTestReason('something odd', causes)).toEqual({ cause: '', detail: 'something odd' });
  });
});
