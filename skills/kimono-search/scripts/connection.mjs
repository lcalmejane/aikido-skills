// Connection to the Kimono server of the project, without loading its MCP tools in the conversation.
// HTTP: one short session per command. Stdio: a helper process keeps the server warm for the next commands.
// Tokens come from the environment or the host's own configuration; they are never printed nor written.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { connect as dial, createServer } from 'node:net';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const PROJECT_FILES = ['.mcp.json', '.vscode/mcp.json', '.cursor/mcp.json', '.kiro/settings/mcp.json', '.roo/mcp.json', '.amazonq/mcp.json'];
const CALL_MS = 120_000;
const IDLE_MS = 15 * 60_000;
const HELPER = fileURLToPath(import.meta.url);

const readJson = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return undefined; } };

/** `${VAR}`, `${VAR:-default}`, `${env:VAR}` and `${workspaceFolder}`, as agent hosts write them. */
export function expand(value, env, root) {
  if (Array.isArray(value)) return value.map((v) => expand(v, env, root));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v, env, root)]));
  if (typeof value !== 'string') return value;
  return value.replaceAll('${workspaceFolder}', root).replace(/\$\{(?:env:)?(\w+)(?::-([^}]*))?\}/g, (_, name, fallback) => {
    const found = env[name] ?? fallback;
    if (found === undefined) throw new Error(`The Kimono configuration needs the environment variable ${name}.`);
    return found;
  });
}

const kimonoOf = (servers) => {
  const usable = Object.entries(servers ?? {}).filter(([, s]) => s && !s.disabled && (s.url || s.command));
  return (usable.find(([n]) => n === 'kimono') ?? usable.find(([n]) => /kimono/i.test(n)))?.[1];
};

/** @returns {{kind: 'http'|'stdio', source: string, root: string, url?: string, headers?: object, command?: string, args?: string[], env?: object}} */
export function findServer(cwd = process.cwd(), env = process.env, home = homedir()) {
  const normal = (s, source, root) => {
    const x = expand(s, env, root);
    return x.url ? { kind: 'http', source, root, url: x.url, headers: x.headers ?? {} }
      : { kind: 'stdio', source, root, command: x.command, args: x.args ?? [], env: x.env ?? {} };
  };
  if (env.KIMONO_URL) {
    return { kind: 'http', source: 'KIMONO_URL', root: cwd, url: env.KIMONO_URL, headers: env.KIMONO_TOKEN ? { authorization: `Bearer ${env.KIMONO_TOKEN}` } : {} };
  }
  const personal = readJson(join(home, '.claude.json'));
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    for (const file of PROJECT_FILES) {
      const config = readJson(join(dir, file));
      const server = kimonoOf(config?.mcpServers) ?? kimonoOf(config?.servers);
      if (server) return normal(server, file, dir);
    }
    const server = kimonoOf(personal?.projects?.[dir]?.mcpServers);
    if (server) return normal(server, '~/.claude.json', dir);
    if (dirname(dir) === dir) break;
  }
  const server = kimonoOf(personal?.mcpServers);
  if (server) return normal(server, '~/.claude.json', resolve(cwd));
  throw new Error('No Kimono server found: set KIMONO_URL (and KIMONO_TOKEN), or declare "kimono" in the project MCP file (.mcp.json).');
}

const HELLO = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'kimono-search', version: '1' } };

/** Answer of a tool call: its JSON, or an error with the server's own words. */
export function answer(message, name) {
  if (message?.error) throw new Error(`${name}: ${message.error.message ?? 'refused'}`);
  const text = (message?.result?.content ?? []).map((c) => c.text ?? '').join('');
  if (message?.result?.isError) throw new Error(`${name}: ${text.slice(0, 400)}`);
  try { return JSON.parse(text); } catch { return text; }
}

async function openHttp(server) {
  let session, id = 0;
  const send = async (method, params, notify) => {
    const mine = notify ? undefined : ++id;
    let reply;
    try {
      reply = await fetch(server.url, {
        method: 'POST', signal: AbortSignal.timeout(CALL_MS),
        headers: { ...server.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(session ? { 'mcp-session-id': session } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}), ...(mine ? { id: mine } : {}) }),
      });
    } catch (e) { const why = e.cause?.code ?? e.name; throw new Error(why === 'EPERM' ? 'the sandbox of this shell blocks the Kimono server (EPERM): use the Kimono MCP tools instead.' : `Kimono does not answer (${why}).`); }
    session ??= reply.headers.get('mcp-session-id') ?? undefined;
    const text = await reply.text();
    if (!reply.ok) throw new Error(`Kimono refused ${method}: HTTP ${reply.status}.`);
    if (notify) return undefined;
    const messages = text.trimStart().startsWith('{') ? [JSON.parse(text)]
      : text.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)));
    return messages.find((m) => m.id === mine);
  };
  const hello = await send('initialize', HELLO);
  if (!hello?.result) throw new Error('Kimono refused the connection.');
  await send('notifications/initialized', undefined, true);
  return {
    call: async (name, args) => answer(await send('tools/call', { name, arguments: args }), name),
    close: async () => {
      if (session) await fetch(server.url, { method: 'DELETE', headers: { ...server.headers, 'mcp-session-id': session }, signal: AbortSignal.timeout(2000) }).catch(() => {});
    },
  };
}

/** Text of a launcher script: once an update has rewritten it, a helper started before must not be reused. */
function launcherText(command) {
  try { return statSync(command).size < 65_536 ? readFileSync(command, 'utf8') : ''; } catch { return ''; }
}

/** Private address of the helper of this server: its folder belongs to the user alone. */
function address(server) {
  const key = createHash('sha256').update(JSON.stringify([HELPER, server.root, server.command, server.args, server.env, launcherText(server.command)])).digest('hex').slice(0, 16);
  if (process.platform === 'win32') return `\\\\.\\pipe\\kimono-search-${userInfo().username}-${key}`;
  const dir = join(tmpdir(), `kimono-search-${process.getuid()}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid()) throw new Error(`${dir} does not belong to you.`);
  chmodSync(dir, 0o700);
  return join(dir, `${key}.sock`);
}

const reach = (path) => new Promise((ok, ko) => { const s = dial(path, () => ok(s)); s.once('error', ko); });

async function openStdio(server) {
  const path = address(server);
  let socket = await reach(path).catch(() => undefined);
  if (!socket) {
    // The server definition goes through the helper's environment: a token never shows in a process list.
    const helper = spawn(process.execPath, [HELPER], { detached: true, stdio: 'ignore', cwd: server.root, env: { ...process.env, KIMONO_SEARCH_HELPER: JSON.stringify(server) } });
    helper.once('error', () => {});
    helper.unref();
    for (const limit = Date.now() + 10_000; !socket;) {
      socket = await reach(path).catch(() => undefined);
      if (!socket && Date.now() > limit) throw new Error('The Kimono helper did not start.');
      if (!socket) await new Promise((ok) => setTimeout(ok, 40));
    }
  }
  const waiting = new Map();
  let id = 0;
  createInterface({ input: socket }).on('line', (line) => { const m = JSON.parse(line); waiting.get(m.id)?.(m); waiting.delete(m.id); });
  const lost = () => { for (const done of waiting.values()) done({ error: { message: 'the Kimono server stopped' } }); waiting.clear(); };
  socket.on('error', lost).on('close', lost);
  return {
    call: (name, args) => new Promise((ok, ko) => {
      const mine = ++id;
      const timer = setTimeout(() => { waiting.delete(mine); ko(new Error(`${name}: no answer after ${CALL_MS / 1000} s`)); }, CALL_MS);
      waiting.set(mine, (m) => { clearTimeout(timer); try { ok(answer(m, name)); } catch (e) { ko(e); } });
      if (socket.destroyed) lost(); else socket.write(`${JSON.stringify({ id: mine, name, args })}\n`);
    }),
    close: async () => { socket.end(); socket.unref(); },
  };
}

export const openServer = (server) => (server.kind === 'http' ? openHttp(server) : openStdio(server));

/** Helper process: listens first (a second helper gives way), then starts the stdio server and relays calls until idle. */
async function serve(server) {
  const path = address(server);
  const clients = new Set();
  let child, ready, id = 1, idle;
  const pending = new Map();
  const stop = () => { child?.kill(); if (process.platform !== 'win32' && existsSync(path)) unlinkSync(path); process.exit(0); };
  const alive = () => { clearTimeout(idle); idle = setTimeout(() => (pending.size ? alive() : stop()), IDLE_MS); };
  const send = (m) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
  const listener = createServer((client) => {
    clients.add(client);
    client.on('close', () => clients.delete(client)).on('error', () => {});
    createInterface({ input: client }).on('line', async (line) => {
      alive();
      const { id: theirs, name, args } = JSON.parse(line);
      await ready;
      const mine = ++id;
      pending.set(mine, (m) => { if (!client.destroyed) client.write(`${JSON.stringify({ id: theirs, result: m.result, error: m.error })}\n`); });
      send({ id: mine, method: 'tools/call', params: { name, arguments: args } });
    });
  });
  const listen = () => new Promise((ok, ko) => listener.once('error', ko).listen(path, ok));
  try { await listen(); } catch {
    const other = await reach(path).catch(() => undefined);
    if (other) process.exit(0);
    unlinkSync(path);
    await listen();
  }
  const { KIMONO_SEARCH_HELPER: _, ...env } = process.env;
  child = spawn(server.command, server.args, { cwd: server.root, env: { ...env, ...server.env }, stdio: ['pipe', 'pipe', 'ignore'], shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(server.command) });
  child.once('error', stop).once('exit', stop);
  child.stdin.on('error', stop);
  createInterface({ input: child.stdout }).on('line', (line) => {
    let m; try { m = JSON.parse(line); } catch { return; }
    pending.get(m.id)?.(m); pending.delete(m.id);
  });
  ready = new Promise((ok) => pending.set(1, (m) => { if (m.error) stop(); send({ method: 'notifications/initialized' }); ok(); }));
  send({ id: 1, method: 'initialize', params: HELLO });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, stop);
  alive();
}

if (process.argv[1] === HELPER && process.env.KIMONO_SEARCH_HELPER) await serve(JSON.parse(process.env.KIMONO_SEARCH_HELPER));
