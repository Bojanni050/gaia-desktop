import { describe, it, expect, vi } from 'vitest';
import {
  parseDesktopFrame,
  normalizePath,
  isWithinAllowed,
  blockedCommandHit,
  checkLimits,
  toolCallsFor,
  foldersMatching,
  indexResultText,
  readToolResult,
  truncateOutput,
  openableUrl,
  createDesktopActions,
  MAX_OUTPUT_CHARS,
  MAX_MCP_OUTPUT_CHARS,
} from './desktopActions';
import { buildStreamTurnBody } from './contract';

const DESKTOP = {
  enabled: true,
  serverId: 'dc',
  allowedDirs: ['C:\\Users\\bo\\Documents'],
  blockedCommands: ['rm -rf', 'format '],
};

const frame = (fields) => ({
  id: 'a1',
  skill: 'run-command',
  policy: 'confirm',
  status: 'awaiting_confirmation',
  summary: 'Run command: npm test',
  input: { command: 'npm test' },
  conversationId: 'c1',
  ...fields,
});

function setup({ settings = DESKTOP, mcp, callTool, listTools, getPlaces, searchIndex, indexAvailable, openUrl } = {}) {
  const request = vi.fn(async () => ({ status: 204 }));
  const tool = callTool || vi.fn(async () => ({ content: [{ type: 'text', text: 'ok-output' }] }));
  const opener = openUrl || vi.fn(async () => undefined);
  const controller = createDesktopActions({
    request,
    callTool: tool,
    listTools: listTools || vi.fn(async () => []),
    getSettings: async () => ({ desktop: settings, ...(mcp ? { mcp } : {}) }),
    ...(getPlaces ? { getPlaces } : {}),
    ...(searchIndex ? { searchIndex } : {}),
    ...(indexAvailable ? { indexAvailable } : {}),
    openUrl: opener,
  });
  const posts = () => request.mock.calls.map(([r]) => [r.path, r.body]);
  return { controller, request, tool, openUrl: opener, posts };
}

describe('the turn body', () => {
  it('declares desktop only when asked to, and never as false', () => {
    const messages = [{ role: 'user', content: 'hoi' }];
    expect(buildStreamTurnBody(messages, 't1', { desktop: true }).desktop).toBe(true);
    expect('desktop' in buildStreamTurnBody(messages, 't1', { desktop: false })).toBe(false);
    expect('desktop' in buildStreamTurnBody(messages, 't1')).toBe(false);
  });
  it('sends which skills this machine can carry, and stays silent when it cannot say', () => {
    const messages = [{ role: 'user', content: 'hoi' }];
    expect(buildStreamTurnBody(messages, 't1', { desktop: true, desktopSkills: ['open-url'] }).desktopSkills).toEqual(['open-url']);
    // No list means "all of them" to the server, which is what an older build implies.
    expect('desktopSkills' in buildStreamTurnBody(messages, 't1', { desktop: true })).toBe(false);
    // And nothing about skills rides a turn that has no desktop at all.
    expect('desktopSkills' in buildStreamTurnBody(messages, 't1', { desktop: false, desktopSkills: ['open-url'] })).toBe(false);
  });
  it('carries the MCP tools this machine offers, and nothing when there are none', () => {
    const messages = [{ role: 'user', content: 'hoi' }];
    const tools = [{ serverId: 's', server: 'CortexIQ', tool: 'recall', confirm: true }];
    expect(buildStreamTurnBody(messages, 't1', { desktop: true, desktopTools: tools }).desktopTools).toEqual(tools);
    expect('desktopTools' in buildStreamTurnBody(messages, 't1', { desktop: true, desktopTools: [] })).toBe(false);
    expect('desktopTools' in buildStreamTurnBody(messages, 't1', { desktop: false, desktopTools: tools })).toBe(false);
  });
});

describe('frames', () => {
  it('keeps what the client needs and fails closed on an unclear policy', () => {
    expect(parseDesktopFrame(frame({ policy: 'whatever' })).policy).toBe('confirm');
    expect(parseDesktopFrame(frame({ policy: 'auto' })).policy).toBe('auto');
    expect(parseDesktopFrame(null)).toBeNull();
    expect(parseDesktopFrame({ skill: 'x', status: 'approved' })).toBeNull();
  });
});

describe('the person\u2019s limits', () => {
  it('resolves paths before comparing them', () => {
    expect(normalizePath('C:\\Users\\Bo\\Documents\\..\\Documents\\a.txt')).toBe('c:/users/bo/documents/a.txt');
    expect(normalizePath('relative/path')).toBeNull();
    expect(normalizePath('~/x')).toBeNull();
    expect(normalizePath('/a/../..')).toBeNull();
  });

  it('allows the folder itself and what is inside it, case-insensitively on Windows', () => {
    const dirs = DESKTOP.allowedDirs;
    expect(isWithinAllowed('C:\\Users\\bo\\Documents', dirs)).toBe(true);
    expect(isWithinAllowed('c:/users/BO/documents/sub/a.txt', dirs)).toBe(true);
  });

  it('refuses outside the folders, including look-alikes and ..-escapes', () => {
    const dirs = DESKTOP.allowedDirs;
    expect(isWithinAllowed('C:\\Users\\bo\\Documents2\\a.txt', dirs)).toBe(false);
    expect(isWithinAllowed('C:\\Users\\bo\\Documents\\..\\.ssh\\id_rsa', dirs)).toBe(false);
    expect(isWithinAllowed('D:\\Documents\\a.txt', dirs)).toBe(false);
    expect(isWithinAllowed('C:\\Users\\bo\\Documents\\a.txt', [])).toBe(false);
    expect(isWithinAllowed('C:\\Users\\bo\\Documents\\a.txt', [''])).toBe(false);
  });

  it('matches the blocklist regardless of case and spacing', () => {
    expect(blockedCommandHit('RM   -RF /tmp', DESKTOP.blockedCommands)).toBe('rm -rf');
    expect(blockedCommandHit('npm test', DESKTOP.blockedCommands)).toBeNull();
    expect(blockedCommandHit('anything', ['', '  '])).toBeNull();
  });

  it('gives a reason for every refusal', () => {
    const outside = checkLimits('file-read', { path: 'C:\\Windows\\system.ini' }, DESKTOP);
    expect(outside.ok).toBe(false);
    expect(outside.reason).toMatch(/toegestane mappen/);
    expect(checkLimits('run-command', { command: 'rm -rf x' }, DESKTOP).ok).toBe(false);
    expect(checkLimits('run-command', { command: '' }, DESKTOP).ok).toBe(false);
    expect(checkLimits('delete-all', {}, DESKTOP).ok).toBe(false);
    expect(checkLimits('file-read', { path: 'C:\\Users\\bo\\Documents\\a.txt' }, DESKTOP).ok).toBe(true);
    expect(checkLimits('run-command', { command: 'npm test' }, DESKTOP).ok).toBe(true);
  });

  it('lets a web address through without asking about folders, and refuses anything else', () => {
    // The allowed folders are about files; opening a page has nothing to do with them.
    const noFolders = { enabled: true, serverId: 'dc', allowedDirs: [] };
    expect(checkLimits('open-url', { url: 'https://nu.nl' }, noFolders).ok).toBe(true);
    for (const refused of ['javascript:alert(1)', 'file:///C:/secret.txt', 'ms-settings:privacy', 'data:text/html,hi', 'nu.nl', 'https://user:pw@example.com', '']) {
      expect(checkLimits('open-url', { url: refused }, noFolders).ok).toBe(false);
    }
    expect(openableUrl('  https://nu.nl  ')).toBe('https://nu.nl/');
    expect(openableUrl(undefined)).toBeNull();
  });
});

describe('mapping skills onto Desktop Commander', () => {
  it('maps the four skills and nothing else', () => {
    expect(toolCallsFor('file-read', { path: 'p' })[0]).toEqual({ tool: 'read_file', args: { path: 'p' } });
    expect(toolCallsFor('file-write', { path: 'p', content: 'x' })[0].tool).toBe('write_file');
    expect(toolCallsFor('run-command', { command: 'ls' })[0].tool).toBe('start_process');
    expect(toolCallsFor('something-else', {})).toEqual([]);
  });

  it('opens a web address itself, with no tool server involved', () => {
    expect(toolCallsFor('open-url', { url: ' https://nu.nl ' })).toEqual([
      { native: 'open-url', args: { url: 'https://nu.nl/' } },
    ]);
  });

  it('finds folders by listing a few levels and keeping matching folder names, as full paths', () => {
    const listing = [
      '[FILE] txtjes-notes.txt',
      '[DIR] Claude Skills',
      '[DIR] txtjes',
      '[FILE] txtjes\\a.txt',
      '[DIR] Astra\\More TXTJES copy',
      '[DIR] other\\txtjes-old\\deep',
    ].join('\n');
    expect(foldersMatching(listing, 'D:\\Desk\\', 'TxtJes')).toBe(
      ['[DIR] D:\\Desk\\txtjes', '[DIR] D:\\Desk\\Astra\\More TXTJES copy'].join('\n'),
    );
    expect(foldersMatching(listing, 'D:\\Desk', 'nope')).toMatch(/Geen map met "nope"/);

    const [call] = toolCallsFor('file-search', { path: 'D:\\Desk', query: 'txtjes', where: 'folders' });
    expect(call.tool).toBe('list_directory');
    expect(call.args).toEqual({ path: 'D:\\Desk', depth: 3 });
    expect(call.transform(listing)).toContain('[DIR] D:\\Desk\\txtjes');
  });

  it('asks the index for an index search, and shows only what lies inside the allowed folders', () => {
    const [call] = toolCallsFor('file-search', { path: 'D:/', query: 'txtjes', where: 'index', kind: 'folders' });
    expect(call).toEqual({ native: 'index', args: { query: 'txtjes', kind: 'folders', path: 'D:/' } });

    const hits = ['D:/OneDrive/Bureaublad/txtjes', 'C:/Users/bojan/OneDrive/Bureaublad/txtjes', 'N:/txtjes', 7];
    // N: is known to the index but not allowed: it never reaches Gaia
    expect(indexResultText(hits, ['D:/', 'C:/'], undefined)).toBe(
      ['D:/OneDrive/Bureaublad/txtjes', 'C:/Users/bojan/OneDrive/Bureaublad/txtjes'].join('\n'),
    );
    // asked about D: only
    expect(indexResultText(hits, ['D:/', 'C:/'], 'D:/')).toBe('D:/OneDrive/Bureaublad/txtjes');
    expect(indexResultText(['N:/txtjes'], ['D:/'], undefined)).toMatch(/Niets gevonden/);
    expect(indexResultText(undefined, ['D:/'], undefined)).toMatch(/Niets gevonden/);
    const many = Array.from({ length: 80 }, (_, n) => `D:/f${n}`);
    expect(indexResultText(many, ['D:/'], undefined).split('\n')).toHaveLength(50);
  });

  it('searches names by default, and contents only when asked', () => {
    const types = (where) => toolCallsFor('file-search', { path: 'p', query: 'q', where }).map((c) => c.args.searchType);
    expect(types(undefined)).toEqual(['files']);
    expect(types('names')).toEqual(['files']);
    expect(types('anything-else')).toEqual(['files']);
    expect(types('contents')).toEqual(['content']);
    expect(types('both')).toEqual(['files', 'content']);
  });

  it('reads the text and the error flag of a tool result, and clips output', () => {
    expect(readToolResult({ content: [{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }] })).toEqual({
      text: 'a\nb',
      isError: false,
    });
    expect(readToolResult({ content: [], isError: true }).isError).toBe(true);
    expect(truncateOutput('x'.repeat(MAX_OUTPUT_CHARS + 50)).length).toBe(MAX_OUTPUT_CHARS + 1);
  });
});

describe('a read runs without a prompt', () => {
  it('executes an auto action once it is approved and reports the output', async () => {
    const { controller, tool, posts } = setup();
    await controller.handleFrame(
      frame({ id: 'r1', skill: 'file-read', policy: 'auto', status: 'approved', input: { path: 'C:\\Users\\bo\\Documents\\a.txt' } })
    );
    expect(controller.getSnapshot().prompts).toEqual([]);
    expect(tool).toHaveBeenCalledWith('dc', 'read_file', { path: 'C:\\Users\\bo\\Documents\\a.txt' });
    expect(posts()).toEqual([['desktop/actions/r1/result', { ok: true, output: 'ok-output' }]]);
  });

  it('refuses a read outside the allowed folders and says why', async () => {
    const { controller, tool, posts } = setup();
    await controller.handleFrame(
      frame({ id: 'r2', skill: 'file-read', policy: 'auto', status: 'approved', input: { path: 'C:\\Windows\\system.ini' } })
    );
    expect(tool).not.toHaveBeenCalled();
    const [[path, body]] = posts();
    expect(path).toBe('desktop/actions/r2/result');
    expect(body.ok).toBe(false);
    expect(body.output).toMatch(/buiten de toegestane mappen/);
  });
});

describe('a website opens without a prompt', () => {
  const approved = (fields) =>
    frame({ id: 'w1', skill: 'open-url', policy: 'auto', status: 'approved', summary: 'Open website: https://nu.nl/', input: { url: 'https://nu.nl/' }, ...fields });

  it('opens it with the app\u2019s own opener and reports that it did', async () => {
    const { controller, tool, openUrl, posts } = setup();
    await controller.handleFrame(approved());
    expect(controller.getSnapshot().prompts).toEqual([]);
    expect(openUrl).toHaveBeenCalledWith('https://nu.nl/');
    expect(tool).not.toHaveBeenCalled();
    expect(posts()).toEqual([['desktop/actions/w1/result', { ok: true, output: 'Geopend in je browser: https://nu.nl/' }]]);
  });

  it('needs no Desktop Commander at all', async () => {
    const { controller, openUrl, posts } = setup({ settings: { enabled: true, allowedDirs: [] } });
    await controller.handleFrame(approved({ id: 'w2' }));
    expect(openUrl).toHaveBeenCalledWith('https://nu.nl/');
    expect(posts()[0][1].ok).toBe(true);
  });

  it('refuses a link that is not a web address, and opens nothing', async () => {
    const { controller, openUrl, posts } = setup();
    await controller.handleFrame(approved({ id: 'w3', input: { url: 'javascript:alert(1)' } }));
    expect(openUrl).not.toHaveBeenCalled();
    expect(posts()).toEqual([
      ['desktop/actions/w3/result', { ok: false, output: 'Dat is geen volledig webadres (http of https); ik open niets anders.' }],
    ]);
  });

  it('says so when the browser would not start', async () => {
    const failing = vi.fn(async () => {
      throw new Error('no shell');
    });
    const { controller, posts } = setup({ openUrl: failing });
    await controller.handleFrame(approved({ id: 'w4' }));
    expect(posts()).toEqual([['desktop/actions/w4/result', { ok: false, output: 'Die pagina kon ik niet openen.' }]]);
  });
});

describe('which skills this machine can really carry out', () => {
  it('offers the page opener with nothing but the switch', async () => {
    const { controller } = setup({ settings: { enabled: true, allowedDirs: [] } });
    expect(await controller.availableSkills()).toEqual(['open-url']);
    expect(await controller.isAvailable()).toBe(true);
  });

  it('adds the file skills when Desktop Commander answers and a folder is allowed', async () => {
    const { controller } = setup();
    expect(await controller.availableSkills()).toEqual(['file-read', 'file-search', 'file-write', 'run-command', 'open-url']);
  });

  it('keeps the page opener when the commander is down or no folder is allowed', async () => {
    const down = setup({ listTools: vi.fn(async () => { throw new Error('no commander'); }) });
    expect(await down.controller.availableSkills()).toEqual(['open-url']);
    const noDirs = setup({ settings: { ...DESKTOP, allowedDirs: [] } });
    expect(await noDirs.controller.availableSkills()).toEqual(['open-url']);
  });

  it('offers nothing when the person turned it off', async () => {
    const { controller } = setup({ settings: { ...DESKTOP, enabled: false } });
    expect(await controller.availableSkills()).toEqual([]);
    expect(await controller.isAvailable()).toBe(false);
  });

  it('does not ask Desktop Commander at all when no server is configured', async () => {
    const listTools = vi.fn(async () => []);
    const { controller } = setup({ settings: { enabled: true, allowedDirs: ['C:\\Users\\bo\\Documents'] }, listTools });
    expect(await controller.availableSkills()).toEqual(['open-url']);
    expect(listTools).not.toHaveBeenCalled();
  });
});

describe('a write or command asks first', () => {
  it('shows a prompt with the full input and runs nothing yet', async () => {
    const { controller, tool, request } = setup();
    await controller.handleFrame(frame());
    const [prompt] = controller.getSnapshot().prompts;
    expect(prompt.summary).toBe('Run command: npm test');
    expect(prompt.input).toEqual({ command: 'npm test' });
    expect(tool).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it('runs after approval, and reports the result', async () => {
    const { controller, tool, posts } = setup();
    await controller.handleFrame(frame());
    await controller.decide('a1', true);
    expect(controller.getSnapshot().prompts).toEqual([]);
    expect(tool).not.toHaveBeenCalled(); // approval alone runs nothing; the server's `approved` does
    await controller.handleFrame(frame({ status: 'approved' }));
    expect(tool).toHaveBeenCalledWith('dc', 'start_process', { command: 'npm test', timeout_ms: 15000 });
    expect(posts()).toEqual([
      ['desktop/actions/a1/decision', { approved: true }],
      ['desktop/actions/a1/result', { ok: true, output: 'ok-output' }],
    ]);
  });

  it('does not run after a refusal, and Gaia is told so', async () => {
    const { controller, tool, posts } = setup();
    await controller.handleFrame(frame());
    await controller.decide('a1', false);
    await controller.handleFrame(frame({ status: 'denied' }));
    expect(tool).not.toHaveBeenCalled();
    expect(posts()).toEqual([['desktop/actions/a1/decision', { approved: false }]]);
  });

  it('never runs a confirm action the person did not approve here, even if the frame says approved', async () => {
    const { controller, tool, posts } = setup();
    await controller.handleFrame(frame({ status: 'approved' }));
    expect(tool).not.toHaveBeenCalled();
    const [[, body]] = posts();
    expect(body.ok).toBe(false);
  });

  it('refuses a blocked command without a prompt, by denying it', async () => {
    const { controller, tool, posts } = setup();
    await controller.handleFrame(frame({ input: { command: 'rm -rf /' } }));
    expect(controller.getSnapshot().prompts).toEqual([]);
    expect(controller.getSnapshot().notice).toMatch(/blokkadelijst/);
    expect(tool).not.toHaveBeenCalled();
    expect(posts()).toEqual([['desktop/actions/a1/decision', { approved: false }]]);
  });

  it('refuses a write outside the allowed folders without a prompt', async () => {
    const { controller, posts } = setup();
    await controller.handleFrame(
      frame({ skill: 'file-write', input: { path: 'C:\\Windows\\x.txt', content: 'hi' } })
    );
    expect(controller.getSnapshot().prompts).toEqual([]);
    expect(posts()).toEqual([['desktop/actions/a1/decision', { approved: false }]]);
  });

  it('treats an unknown skill as nothing to run', async () => {
    const { controller, tool, posts } = setup();
    await controller.handleFrame(frame({ id: 'u1', skill: 'teleport', policy: 'auto', status: 'approved', input: {} }));
    expect(tool).not.toHaveBeenCalled();
    expect(posts()[0][1].ok).toBe(false);
  });
});

describe('several actions, repeats and endings', () => {
  it('keeps one prompt per id and ignores a repeated frame', async () => {
    const { controller } = setup();
    await controller.handleFrame(frame({ id: 'a' }));
    await controller.handleFrame(frame({ id: 'b', input: { command: 'ls' }, summary: 'Run command: ls' }));
    await controller.handleFrame(frame({ id: 'a' }));
    expect(controller.getSnapshot().prompts.map((p) => p.id)).toEqual(['a', 'b']);
  });

  it('runs an approved action only once when the frame repeats', async () => {
    const { controller, tool } = setup();
    await controller.handleFrame(frame());
    await controller.decide('a1', true);
    await controller.handleFrame(frame({ status: 'approved' }));
    await controller.handleFrame(frame({ status: 'approved' }));
    expect(tool).toHaveBeenCalledTimes(1);
  });

  it('answers a prompt only once', async () => {
    const { controller, request } = setup();
    await controller.handleFrame(frame());
    await controller.decide('a1', true);
    await controller.decide('a1', false);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('clears the prompt when the server says it expired', async () => {
    const { controller, request } = setup();
    await controller.handleFrame(frame());
    await controller.handleFrame(frame({ status: 'expired' }));
    expect(controller.getSnapshot().prompts).toEqual([]);
    expect(request).not.toHaveBeenCalled();
  });

  it('clears every prompt when the turn is interrupted', async () => {
    const { controller } = setup();
    await controller.handleFrame(frame({ id: 'a' }));
    await controller.handleFrame(frame({ id: 'b' }));
    controller.abortAll();
    expect(controller.getSnapshot().prompts).toEqual([]);
  });

  it('does not report the result of an action that was interrupted while running', async () => {
    let finish;
    const callTool = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    const { controller, posts } = setup({ callTool });
    await controller.handleFrame(frame());
    await controller.decide('a1', true);
    const running = controller.handleFrame(frame({ status: 'approved' }));
    await vi.waitFor(() => expect(callTool).toHaveBeenCalled());
    controller.abortAll();
    finish({ content: [{ type: 'text', text: 'late' }] });
    await running;
    expect(posts().filter(([path]) => path.endsWith('/result'))).toEqual([]);
  });

  it('reports a failure with a calm notice when Desktop Commander drops away mid-turn', async () => {
    const callTool = vi.fn(async () => {
      throw new Error('spawn failed');
    });
    const { controller, posts } = setup({ callTool });
    await controller.handleFrame(frame());
    await controller.decide('a1', true);
    await controller.handleFrame(frame({ status: 'approved' }));
    const result = posts().find(([path]) => path.endsWith('/result'));
    expect(result[1].ok).toBe(false);
    expect(controller.getSnapshot().notice).toMatch(/Desktop Commander/);
  });

  it('turns a tool-reported error into ok:false', async () => {
    const callTool = vi.fn(async () => ({ content: [{ type: 'text', text: 'nope' }], isError: true }));
    const { controller, posts } = setup({ callTool });
    await controller.handleFrame(frame({ id: 'r', skill: 'file-read', policy: 'auto', status: 'approved', input: { path: 'C:\\Users\\bo\\Documents\\x' } }));
    expect(posts()[0][1]).toEqual({ ok: false, output: 'nope' });
  });

  it('clips large output before sending it', async () => {
    const callTool = vi.fn(async () => ({ content: [{ type: 'text', text: 'x'.repeat(50000) }] }));
    const { controller, posts } = setup({ callTool });
    await controller.handleFrame(frame({ id: 'r', skill: 'file-read', policy: 'auto', status: 'approved', input: { path: 'C:\\Users\\bo\\Documents\\x' } }));
    expect(posts()[0][1].output.length).toBe(MAX_OUTPUT_CHARS + 1);
  });

  it('shows nothing and sends nothing if the answer is rejected as already gone (404/409)', async () => {
    const request = vi.fn(async () => {
      throw { kind: 'communication', message: 'communication error: server responded with status 409' };
    });
    const controller = createDesktopActions({
      request,
      callTool: vi.fn(),
      listTools: vi.fn(),
      getSettings: async () => ({ desktop: DESKTOP }),
    });
    await controller.handleFrame(frame());
    await controller.decide('a1', true);
    expect(controller.getSnapshot().prompts).toEqual([]);
    expect(controller.getSnapshot().notice).toBeNull();
  });
});

describe('whether a turn may offer desktop', () => {
  it('is false only when the person switched it off', async () => {
    expect(await setup({ settings: { ...DESKTOP, enabled: false } }).controller.isAvailable()).toBe(false);
  });

  it('is still true without folders or without Desktop Commander — the page opener is built into the app', async () => {
    expect(await setup({ settings: { ...DESKTOP, allowedDirs: [] } }).controller.isAvailable()).toBe(true);
    expect(await setup({ settings: { ...DESKTOP, allowedDirs: ['  '] } }).controller.isAvailable()).toBe(true);
    const down = setup({ listTools: vi.fn(async () => { throw new Error('no'); }) });
    expect(await down.controller.isAvailable()).toBe(true);
    expect(await down.controller.availableSkills()).toEqual(['open-url']);
  });

  it('is true when allowed and running, and does not start the server again straight away', async () => {
    const listTools = vi.fn(async () => []);
    const { controller } = setup({ listTools });
    expect(await controller.isAvailable()).toBe(true);
    expect(await controller.isAvailable()).toBe(true);
    expect(listTools).toHaveBeenCalledTimes(1);
  });

  it('runs an index search through the index, not Desktop Commander, and says plainly when it is down', async () => {
    const input = { path: 'D:/', query: 'txtjes', where: 'index', kind: 'folders' };
    const searchIndex = vi.fn(async () => ['D:/OneDrive/Bureaublad/txtjes', 'N:/txtjes']);
    const callTool = vi.fn();
    const ok = setup({ settings: { ...DESKTOP, allowedDirs: ['D:/'] }, callTool, searchIndex });
    await ok.controller.handleFrame(frame({ id: 'i1', skill: 'file-search', policy: 'auto', status: 'approved', input }));
    expect(searchIndex).toHaveBeenCalledWith('txtjes', 'folders', 'D:/', 200);
    expect(callTool).not.toHaveBeenCalled();
    // N: is in the index but outside the allowed folders: Gaia only gets the D: hit
    expect(ok.posts()).toEqual([['desktop/actions/i1/result', { ok: true, output: 'D:/OneDrive/Bureaublad/txtjes' }]]);

    const down = setup({
      settings: { ...DESKTOP, allowedDirs: ['D:/'] },
      callTool,
      searchIndex: async () => {
        throw new Error('Everything is not running');
      },
    });
    await down.controller.handleFrame(frame({ id: 'i2', skill: 'file-search', policy: 'auto', status: 'approved', input }));
    const [[, body]] = down.posts();
    expect(body.ok).toBe(false);
    expect(body.output).toMatch(/zoekindex/);
    expect(down.controller.getSnapshot().notice).toBeNull(); // not a Desktop Commander outage
  });

  it('knows whether the index is available, and remembers the answer briefly', async () => {
    const indexAvailable = vi.fn(async () => true);
    const { controller } = setup({ indexAvailable });
    expect(await controller.isIndexAvailable()).toBe(true);
    expect(await controller.isIndexAvailable()).toBe(true);
    expect(indexAvailable).toHaveBeenCalledTimes(1);
    const down = setup({ indexAvailable: async () => { throw new Error('no'); } });
    expect(await down.controller.isIndexAvailable()).toBe(false);
    expect(await setup().controller.isIndexAvailable()).toBe(false);
  });

  it('reports Desktop, Documents and Downloads only when they are inside the allowed folders', async () => {
    const getPlaces = async () => ({
      home: 'C:/Users/bojan',
      desktop: 'D:/OneDrive/Bureaublad',
      documents: 'D:/OneDrive/Documenten',
      downloads: 'C:/Users/bojan/Downloads',
    });
    const both = setup({ settings: { ...DESKTOP, allowedDirs: ['D:/', 'C:/Users/bojan'] }, getPlaces });
    expect(await both.controller.knownPlaces()).toEqual({
      desktop: 'D:/OneDrive/Bureaublad',
      documents: 'D:/OneDrive/Documenten',
      downloads: 'C:/Users/bojan/Downloads',
    });
    const onlyD = setup({ settings: { ...DESKTOP, allowedDirs: ['D:/'] }, getPlaces });
    expect(await onlyD.controller.knownPlaces()).toEqual({
      desktop: 'D:/OneDrive/Bureaublad',
      documents: 'D:/OneDrive/Documenten',
    });
    const broken = setup({ getPlaces: async () => { throw new Error('no'); } });
    expect(await broken.controller.knownPlaces()).toEqual({});
  });

  it('reports the usable allowed folders, so Gaia knows where she may look', async () => {
    const dirs = ['C:/Users/bojan', ' D:/ ', 'relative', '', '  '];
    const { controller } = setup({ settings: { ...DESKTOP, allowedDirs: dirs } });
    expect(await controller.allowedRoots()).toEqual(['C:/Users/bojan', 'D:/']);
  });
});

describe('the person\'s own MCP servers', () => {
  const SERVERS = {
    servers: [
      { id: 'dc', name: 'Desktop Commander', enabled: true, command: 'npx', args: ['-y', '@wonderwhy-er/desktop-commander@latest'] },
      { id: 'cortex', name: 'CortexIQ', enabled: true, url: 'https://strato.example.ts.net:8444/mcp', auto: true },
      { id: 'off', name: 'Off', enabled: false, url: 'https://off.example/mcp' },
      { id: 'blank', name: 'Blank', enabled: true },
    ],
  };
  const listed = () => ({
    serverId: 'cortex',
    tools: [
      { name: 'recall', description: '  Search   memory.  ', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
      { name: 'broken', description: 'x', inputSchema: { type: 'array' } },
      { name: '', description: 'x' },
    ],
  });

  it('checks an mcp frame against the servers configured here, not against a list', () => {
    const input = { serverId: 'cortex', server: 'CortexIQ', tool: 'recall', arguments: {} };
    expect(checkLimits('mcp', input, DESKTOP, SERVERS.servers)).toEqual({ ok: true });
    expect(checkLimits('mcp', { ...input, serverId: 'off' }, DESKTOP, SERVERS.servers).ok).toBe(false);
    expect(checkLimits('mcp', { ...input, serverId: 'gone' }, DESKTOP, SERVERS.servers).ok).toBe(false);
    expect(checkLimits('mcp', { ...input, serverId: 'blank' }, DESKTOP, SERVERS.servers).ok).toBe(false);
    expect(checkLimits('mcp', { ...input, tool: '' }, DESKTOP, SERVERS.servers).ok).toBe(false);
    expect(checkLimits('mcp', input, DESKTOP, undefined).ok).toBe(false);
  });

  it('turns an mcp skill into one call on that server', () => {
    expect(toolCallsFor('mcp', { serverId: 'cortex', tool: 'recall', arguments: { query: 'x' } }))
      .toEqual([{ mcp: { serverId: 'cortex', tool: 'recall', args: { query: 'x' } } }]);
    // Anything that is not an object is not a call's arguments.
    expect(toolCallsFor('mcp', { serverId: 'cortex', tool: 'recall', arguments: 'x' })[0].mcp.args).toEqual({});
  });

  it('offers only usable servers, shapes the tools, and leaves Desktop Commander to the skills', async () => {
    const listTools = vi.fn(async () => listed());
    const { controller } = setup({ mcp: SERVERS, listTools });
    const tools = await controller.availableTools();
    expect(tools).toEqual([{
      serverId: 'cortex',
      server: 'CortexIQ',
      tool: 'recall',
      description: 'Search memory.',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
      confirm: false,
    }]);
    expect(listTools).toHaveBeenCalledTimes(1);
    expect(listTools).toHaveBeenCalledWith('cortex');
  });

  it('trusts a tool list for a while instead of probing every turn', async () => {
    const listTools = vi.fn(async () => listed());
    const { controller } = setup({ mcp: SERVERS, listTools });
    await controller.availableTools();
    await controller.availableTools();
    expect(listTools).toHaveBeenCalledTimes(1);
  });

  it('offers nothing while work on this computer is off', async () => {
    const listTools = vi.fn(async () => listed());
    const { controller } = setup({ settings: { ...DESKTOP, enabled: false }, mcp: SERVERS, listTools });
    expect(await controller.availableTools()).toEqual([]);
    expect(listTools).not.toHaveBeenCalled();
  });

  it('a server that does not answer offers no tools, and is not an error', async () => {
    const listTools = vi.fn(async () => { throw new Error('down'); });
    const { controller } = setup({ mcp: SERVERS, listTools });
    expect(await controller.availableTools()).toEqual([]);
  });

  it('asks first by default: an mcp frame becomes a prompt, and runs on approval', async () => {
    const servers = { servers: [{ ...SERVERS.servers[1], auto: false }] };
    const { controller, tool, posts } = setup({ mcp: servers });
    await controller.handleFrame(frame({
      id: 'm1',
      skill: 'mcp',
      policy: 'confirm',
      status: 'awaiting_confirmation',
      summary: 'Use CortexIQ: recall',
      input: { serverId: 'cortex', server: 'CortexIQ', tool: 'recall', arguments: { query: 'koffie' } },
    }));
    expect(controller.getSnapshot().prompts.map((p) => p.id)).toEqual(['m1']);
    await controller.decide('m1', true);
    await controller.handleFrame(frame({
      id: 'm1',
      skill: 'mcp',
      policy: 'confirm',
      status: 'approved',
      input: { serverId: 'cortex', server: 'CortexIQ', tool: 'recall', arguments: { query: 'koffie' } },
    }));
    expect(tool).toHaveBeenCalledWith('cortex', 'recall', { query: 'koffie' });
    expect(posts().find(([path]) => path.endsWith('/result'))[1]).toEqual({ ok: true, output: 'ok-output' });
  });

  it('refuses a prompt for a server that is switched off, without asking', async () => {
    const { controller, posts } = setup({ mcp: SERVERS });
    await controller.handleFrame(frame({
      id: 'm1',
      skill: 'mcp',
      policy: 'auto',
      status: 'awaiting_confirmation',
      input: { serverId: 'off', server: 'Off', tool: 'recall', arguments: {} },
    }));
    expect(controller.getSnapshot().prompts).toEqual([]);
    expect(posts()).toEqual([[`desktop/actions/m1/decision`, { approved: false }]]);
  });

  it("gives an MCP result more room than a desktop skill", async () => {
    const callTool = vi.fn(async () => ({ content: [{ type: 'text', text: 'x'.repeat(50000) }] }));
    const { controller, posts } = setup({ mcp: SERVERS, callTool });
    await controller.handleFrame(frame({
      id: 'm1',
      skill: 'mcp',
      policy: 'auto',
      status: 'approved',
      input: { serverId: 'cortex', server: 'CortexIQ', tool: 'recall', arguments: {} },
    }));
    const result = posts().find(([path]) => path.endsWith('/result'));
    expect(result[1].output.length).toBe(MAX_MCP_OUTPUT_CHARS + 1);
  });

  it('does not blame Desktop Commander when an MCP server drops away', async () => {
    const callTool = vi.fn(async () => { throw new Error('down'); });
    const { controller, posts } = setup({ mcp: SERVERS, callTool });
    await controller.handleFrame(frame({
      id: 'm1',
      skill: 'mcp',
      policy: 'auto',
      status: 'approved',
      input: { serverId: 'cortex', server: 'CortexIQ', tool: 'recall', arguments: {} },
    }));
    expect(controller.getSnapshot().notice).toBeNull();
    const result = posts().find(([path]) => path.endsWith('/result'));
    expect(result[1].ok).toBe(false);
    expect(result[1].output).toMatch(/hulpserver/);
  });
});
