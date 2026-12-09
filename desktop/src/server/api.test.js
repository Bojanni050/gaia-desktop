import { describe, it, expect, vi, beforeEach } from 'vitest';

const invoke = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args) => invoke(...args),
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn(), save: vi.fn() }));

import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { mcpApi, speechApi, libraryApi, getSpeechInfo, pickFolders } from './api';

describe('pickFolders', () => {
  beforeEach(() => openDialog.mockReset());

  it('asks for folders, several at once', async () => {
    openDialog.mockResolvedValue(['C:\\Users\\bo\\Documents']);
    await pickFolders();
    expect(openDialog).toHaveBeenCalledWith({ multiple: true, directory: true });
  });

  it('comes back empty when the person cancels', async () => {
    openDialog.mockResolvedValue(null);
    expect(await pickFolders()).toEqual([]);
  });

  it('treats a single picked folder as a list', async () => {
    openDialog.mockResolvedValue('C:\\Users\\bo\\Projects');
    expect(await pickFolders()).toEqual(['C:\\Users\\bo\\Projects']);
  });
});

describe('mcpApi', () => {
  beforeEach(() => invoke.mockClear());

  it('lists tools through the mcp_list_tools command', async () => {
    invoke.mockResolvedValue({ serverId: 's1', tools: [] });
    await mcpApi.listTools('s1');
    expect(invoke).toHaveBeenCalledWith('mcp_list_tools', { serverId: 's1' });
  });

  it('tests a draft server through mcp_test_server, url and headers included', async () => {
    invoke.mockResolvedValue({ name: 'strato', version: '1.0', toolCount: 2 });
    await mcpApi.testServer('', [], 'https://host:8444/mcp', ['Authorization: Bearer x']);
    expect(invoke).toHaveBeenCalledWith('mcp_test_server', {
      command: '',
      args: [],
      url: 'https://host:8444/mcp',
      headers: ['Authorization: Bearer x'],
    });
  });

  it('calls a tool through mcp_call_tool, arguments passed verbatim', async () => {
    invoke.mockResolvedValue({ content: [] });
    await mcpApi.callTool('s1', 'echo', { message: 'hallo' });
    expect(invoke).toHaveBeenCalledWith('mcp_call_tool', {
      serverId: 's1',
      tool: 'echo',
      arguments: { message: 'hallo' },
    });
  });
});

describe('speechApi', () => {
  beforeEach(() => invoke.mockClear());

  it('returns bytes and the server mime type from the speech_synthesize command', async () => {
    invoke.mockResolvedValue({ audio: [73, 68, 51], mime_type: 'audio/mpeg' });
    const result = await speechApi.synthesize('hallo daar');
    expect(invoke).toHaveBeenCalledWith('speech_synthesize', { text: 'hallo daar', language: null });
    expect(result.bytes).toEqual(new Uint8Array([73, 68, 51]));
    expect(result.mimeType).toBe('audio/mpeg');
  });

  it('still accepts a bare byte array from older shells, labeled wav', async () => {
    invoke.mockResolvedValue([82, 73, 70, 70]);
    const result = await speechApi.synthesize('hello there');
    expect(result.bytes).toEqual(new Uint8Array([82, 73, 70, 70]));
    expect(result.mimeType).toBe('audio/wav');
  });

  it('falls back to wav when the shell sends no mime type', async () => {
    invoke.mockResolvedValue({ audio: [1, 2, 3] });
    const result = await speechApi.synthesize('hi');
    expect(result.mimeType).toBe('audio/wav');
  });
});

describe('libraryApi', () => {
  beforeEach(() => invoke.mockClear());

  it('sends pasted bytes as the raw body, the name in a header', async () => {
    invoke.mockResolvedValue({ id: 'f1', filename: 'pasted-image-20261018-143002.png' });
    const bytes = new Uint8Array([137, 80, 78, 71]);
    await libraryApi.uploadPastedFile(bytes, 'pasted-image-20261018-143002.png');
    expect(invoke).toHaveBeenCalledWith('library_upload_pasted_file', bytes, {
      headers: { 'x-gaia-filename': 'pasted-image-20261018-143002.png' },
    });
  });
});

describe('getSpeechInfo', () => {
  it('returns the voice description body from speech/info', async () => {
    const request = vi.fn(async () => ({
      body: { configured: true, provider: 'mistral', languages: ['en', 'nl'] },
    }));
    const info = await getSpeechInfo(request);
    expect(request).toHaveBeenCalledWith({ method: 'get', path: 'speech/info' });
    expect(info.languages).toContain('nl');
  });

  it('resolves undefined when the request fails — callers keep the legacy gate', async () => {
    await expect(getSpeechInfo(async () => { throw new Error('gone'); })).resolves.toBeUndefined();
    await expect(getSpeechInfo(undefined)).resolves.toBeUndefined();
    await expect(getSpeechInfo(null)).resolves.toBeUndefined();
  });
});
