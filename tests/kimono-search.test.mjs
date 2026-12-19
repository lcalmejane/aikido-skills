import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expand, findServer } from '../skills/kimono-search/scripts/connection.mjs';
import { merge, parse, rankByRole, role } from '../skills/kimono-search/scripts/kimono.mjs';

const SCRIPT = fileURLToPath(new URL('../skills/kimono-search/scripts/kimono.mjs', import.meta.url));
const TOKEN = 'token-that-must-not-show';
const FILES = {
  'src/a.ts': "import x from 'y';\n// Keeps the sessions of a person.\nexport function openSession() {\n  return Session;\n}\nfunction hidden() {}",
  'src/b.ts': '/**\n * Sends messages.\n */\nexport const send = Session;\nexport const other = session;',
  'src/a.test.ts': '// Checks a.\nSession;',
};
let root, server, calls, url;

const put = (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };

/** Small stand-in for Kimono: same answers, searches limited to two files per answer, two searches per call. */
const TOOLS = {
  aikido_search({ queries, mode, pathPrefix = '' }) {
    const files = Object.keys(FILES).filter((f) => f === pathPrefix || f.startsWith(pathPrefix ? `${pathPrefix}/` : ''));
    return { searches: queries.slice(0, 2).map((q) => {
      const shape = new RegExp(mode === 'hybrid' ? q : q.replace('(?-i)', ''));
      const all = files.map((path) => ({ path, ranges: FILES[path].split('\n').flatMap((l, i) => (shape.test(l) ? [[i + 1, i + 1]] : [])) })).filter((r) => r.ranges.length);
      return { results: all.slice(0, 2), ...(all.length > 2 ? { truncated: true } : {}) };
    }) };
  },
  aikido_file({ operation, path, ranges }) {
    if (operation === 'outline') return { symbols: FILES[path].split('\n').flatMap((l, i) => (/function|const/.test(l) ? [{ name: 'x', startLine: i + 1 }] : [])), nextOffset: null };
    const [first, ...remaining] = ranges; // one passage per answer: the rest must be asked again
    if (!FILES[first.path]) return { passages: [], errors: [{ path: first.path, error: 'not found' }], ...(remaining.length ? { remaining } : {}) };
    const lines = FILES[first.path].split('\n'), endLine = Math.min(first.endLine, lines.length);
    return { passages: [{ path: first.path, startLine: first.startLine, endLine, content: lines.slice(first.startLine - 1, endLine).join('\n') }], errors: [], remaining };
  },
  aikido_structure: ({ path }) => ({ text: path && !Object.keys(FILES).some((f) => f.startsWith(path)) ? '' : path === 'src' ? 'a.test.ts test 1 10\na.ts ts 1 10\nb.ts ts 1 10' : path ? `${path.split('/').at(-1)} ts 1 10` : 'src/ (3)' }),
  aikido_graph: ({ edge }) => ({ truncated: !edge, nodes: edge ? [{ id: 'src/b.ts', depth: 1 }, { id: 'src/far.ts', depth: 2 }] : [{ id: 'src/b.ts#send', depth: 1 }, { id: 'src/guess.ts#send', depth: 1, weak: true }] }),
};
const reply = ({ id, method, params }) => ({ jsonrpc: '2.0', id, result: method === 'tools/call' ? { content: [{ type: 'text', text: JSON.stringify(TOOLS[params.name](params.arguments)) }] } : {} });

const run = (args, env = {}) => new Promise((ok) => {
  const { KIMONO_URL: _, KIMONO_TOKEN: __, ...clean } = process.env;
  const child = spawn(process.execPath, [SCRIPT, ...args], { cwd: root, env: { ...clean, HOME: root, USERPROFILE: root, TMPDIR: root, ...env } });
  let out = '', err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  child.on('close', (code) => ok({ code, out, err }));
});
const k = (...args) => run(args, { KIMONO_URL: url, KIMONO_TOKEN: TOKEN });

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'ks-'))); // short path: a Unix socket name is limited to about 100 characters
  calls = [];
  server = createServer((request, response) => {
    let body = '';
    request.on('data', (d) => { body += d; }).on('end', () => {
      calls.push({ method: request.method, session: request.headers['mcp-session-id'], body: body && JSON.parse(body) });
      if (request.headers.authorization !== `Bearer ${TOKEN}`) return response.writeHead(401).end(TOKEN);
      if (request.method === 'DELETE') return response.writeHead(200).end();
      const message = JSON.parse(body);
      if (!message.id) return response.writeHead(202).end();
      response.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 's1' }).end(`event: message\ndata: ${JSON.stringify(reply(message))}\n\n`);
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  url = `http://127.0.0.1:${server.address().port}/mcp`;
});
afterEach(async () => { await new Promise((ok) => server.close(ok)); rmSync(root, { recursive: true, force: true }); });

test('arguments: options anywhere, unknown ones refused', () => {
  assert.deepEqual(parse(['find', 'a | b', '--in', './src/', 'c', '--limit', '2', '--read']), { command: 'find', words: ['a | b', 'c'], options: { in: ['src'], limit: 2, read: true } });
  for (const bad of [['find', '--limit', '0'], ['find', '--in'], ['find', '--wide']]) assert.throws(() => parse(bad));
});

test('several folders after --in are looked for in the project, wherever the command runs', () => {
  put('src/a.ts', ''); put('ui/b.ts', '');
  assert.deepEqual(parse(['find', 'a', '--in', 'src', 'ui', 'a question'], root), { command: 'find', words: ['a', 'a question'], options: { in: ['src', 'ui'] } });
});

test('the role of a file is its first comment, after the imports', () => {
  assert.equal(role(FILES['src/a.ts'].split('\n'), 99), 'Keeps the sessions of a person.');
  assert.equal(role(FILES['src/b.ts'].split('\n'), 99), 'Sends messages.');
  assert.equal(role(['#!/usr/bin/env node', 'const a = 1;', '// later'], 99), '');
});

test('wordings of one question are merged, tests after the code', () => {
  const hit = (path) => ({ path, ranges: [[1, 2]] });
  assert.deepEqual(merge([{ results: [hit('.aikido/m.mjs'), hit('a.test.ts'), hit('x.ts'), hit('y.ts')] }, { results: [hit('y.ts')] }]).map((f) => f.path), ['y.ts', 'x.ts', 'a.test.ts', '.aikido/m.mjs']);
});

test('a file whose name or opening comment speaks of the question comes first, tests and method files stay last', () => {
  const files = ['noise.ts', 'lock.ts', 'lock.test.ts', '.aikido/lock.md'].map((path, i) => ({ path, score: 1 / (10 + i) }));
  const roles = new Map([['lock.ts', 'Vérrou de la base locale']]);
  assert.deepEqual(rankByRole(files, ['verrou de la base'], roles).map((f) => f.path), ['lock.ts', 'noise.ts', 'lock.test.ts', '.aikido/lock.md']);
  assert.deepEqual(rankByRole(files, ['???'], roles), files);
});

test('the server comes from the environment, then from the project, whose variables are expanded', () => {
  put('.mcp.json', JSON.stringify({ mcpServers: { other: { url: 'http://x' }, kimono: { type: 'http', url: 'http://k/mcp', headers: { Authorization: 'Bearer ${K_TOKEN}' } } } }));
  put('deep/er/file', '');
  const found = findServer(join(root, 'deep/er'), { K_TOKEN: 't' }, root);
  assert.deepEqual([found.kind, found.url, found.headers.Authorization, found.root], ['http', 'http://k/mcp', 'Bearer t', root]);
  assert.equal(findServer(root, { KIMONO_URL: 'http://env' }, root).url, 'http://env');
  assert.throws(() => findServer(root, {}, root), /K_TOKEN/);
  assert.equal(expand('${A:-b} ${env:C} ${workspaceFolder}', { C: 'c' }, '/r'), 'b c /r');
});

test('find answers every question in one command, with the role of each file', async () => {
  const { code, out, err } = await k('find', 'openSession', 'send | other', 'nowhere', '--read');
  assert.equal(code, 0, err);
  assert.match(out, /## 1\. openSession\nsrc\/a\.ts:3-3 {2}Keeps the sessions of a person\.\n {4}export function openSession/);
  assert.match(out, /## 2\. send \| other\nsrc\/b\.ts/);
  assert.match(out, /## 3\. nowhere\nnothing found/);
  assert.match(out, /## src\/a\.ts:3-3\nexport function openSession/);
  assert.equal(calls.at(-1).method, 'DELETE', 'the session is closed');
});

test('uses is complete when the server cuts its answer, and keeps the exact case', async () => {
  assert.equal((await k('uses', 'Session')).out, '## Session: 3 lines in 3 files\nsrc/a.test.ts: 2\nsrc/a.ts: 4\nsrc/b.ts: 4\n');
});

test('lines, map, read and impact print short text', async () => {
  assert.equal((await k('lines', '^export const', '--in', 'src/b.ts')).out, '## ^export const\nsrc/b.ts\n  4: export const send = Session;\n  5: export const other = session;\n');
  assert.equal((await k('map', 'src')).out, 'Line and signature of everything each file exports; "internal" when it exports nothing.\n## src/a.ts\nKeeps the sessions of a person.\n  3: function openSession() {\n## src/b.ts\nSends messages.\n  4: const send = Session;\n  5: const other = session;\n## tests\nsrc/a.test.ts\n');
  assert.equal((await k('read', 'src/a.ts:2-2', 'none.ts', 'src/b.ts:4')).out, '## src/a.ts:2-2\n// Keeps the sessions of a person.\n## src/b.ts:4-5\nexport const send = Session;\nexport const other = session;\n## none.ts\nnot found\n');
  assert.equal((await k('impact', 'src/a.ts')).out, '## src/a.ts: 1 direct, 1 indirect\nsrc/b.ts: send\nindirect: src/far.ts\n');
});

test('the root and absolute folders are understood, an unknown folder is refused instead of finding nothing', async () => {
  const whole = (await k('uses', 'Session')).out;
  for (const folder of ['.', './', root]) assert.equal((await k('uses', 'Session', '--in', folder)).out, whole, folder);
  put('src/a.ts', '');
  put('src/b.ts', '');
  for (const folders of [['--in', 'src/a.ts', 'src/b.ts'], ['--in', 'src/a.ts,src/b.ts'], ['--in', 'src/a.ts', '--in', 'src/b.ts']]) {
    assert.equal((await k('uses', 'Session', ...folders)).out, '## Session: 2 lines in 2 files\nsrc/a.ts: 4\nsrc/b.ts: 4\noutside --in: src/ (unchecked files)\n');
  }
  assert.match((await k('find', 'Session', '--in', 'src/a.ts', 'src/b.ts')).out, /src\/a\.ts[\s\S]*src\/b\.ts/);
  assert.equal((await k('uses', 'send', '--in', join(root, 'src'))).out, '## send: 1 lines in 1 files\nsrc/b.ts: 4\n');
  const missing = await k('find', 'Session', '--in', 'lib');
  assert.equal(missing.code, 1);
  assert.match(missing.err, /--in lib: no such folder/);
});

test('a search limited by --in names what it leaves out: a wrong folder does not pass for an absence', async () => {
  FILES['ext/local.ts'] = '// Starts the local server.\nexport const startupLimit = 20_000;';
  try {
    const found = (await k('find', 'startupLimit', '--in', 'src')).out;
    assert.match(found, /## 1\. startupLimit\nnothing found\noutside --in, among the best of the project: ext\/local\.ts:2-2\n/);
    assert.equal((await k('uses', 'startupLimit', '--in', 'src')).out, '## startupLimit: 0 lines in 0 files\noutside --in: ext/ (1 file)\n');
    assert.match((await k('lines', 'startup[A-Z]', '--in', 'src')).out, /outside --in: ext\//);
    for (const command of ['find', 'uses']) assert.doesNotMatch((await k(command, 'startupLimit')).out, /outside/);
    assert.doesNotMatch((await k('find', 'openSession', '--in', 'src')).out, /outside/);
  } finally { delete FILES['ext/local.ts']; }
});

test('a refusal or a missing server is said in one line, without any token', async () => {
  const refused = await run(['check'], { KIMONO_URL: url, KIMONO_TOKEN: 'wrong' });
  assert.deepEqual([refused.code, refused.err], [1, 'kimono: Kimono refused initialize: HTTP 401.\n']);
  assert.match((await run(['check'])).err, /^kimono: No Kimono server found/);
  assert.equal((await k('explode')).code, 1);
});

test('a stdio server is started once and reused, and its variables never reach a command line', { skip: process.platform === 'win32' }, async () => {
  put('server.mjs', `import { appendFileSync } from 'node:fs'; import { createInterface } from 'node:readline';
appendFileSync('starts', process.pid + ' ' + process.ppid + '\\n');
createInterface({ input: process.stdin }).on('line', (l) => { const m = JSON.parse(l); if (m.id) console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: m.method === 'tools/call' ? { content: [{ text: JSON.stringify({ nodes: [{ id: 'src/z.ts', depth: 1 }] }) }] } : {} })); });`);
  put('.mcp.json', JSON.stringify({ mcpServers: { kimono: { type: 'stdio', command: process.execPath, args: ['server.mjs'], env: { SECRET: TOKEN } } } }));
  const results = await Promise.all([run(['impact', 'a']), run(['impact', 'b'])]);
  results.push(await run(['impact', 'c']));
  const starts = readFileSync(join(root, 'starts'), 'utf8').trim().split('\n');
  const helper = Number(starts[0].split(' ')[1]);
  try {
    for (const r of results) assert.match(r.out, /src\/z\.ts/, r.err);
    assert.equal(starts.length, 1);
    assert.doesNotMatch(execFileSync('ps', ['-o', 'command=', '-p', String(helper)], { encoding: 'utf8' }), new RegExp(TOKEN));
  } finally { process.kill(helper); }
});
