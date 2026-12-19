#!/usr/bin/env node
// Kimono from the command line: each command does in one go what takes several MCP calls, and prints short text.
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findServer, openServer } from './connection.mjs';

const HELP = `Usage: node kimono.mjs <command> [arguments] [--in <folder> ...]

  find "question | code words" ...   where things live: one argument per question, "|" adds other wordings
       [--limit 3] [--read]          files shown per question; --read prints the best passage of each question
  uses <name> ...                    every use of exact words, complete list of files and lines
  lines "<regex>" ...                every matching line, with its text
  map <folder|file> ...              role and exports of every file: enough to document or discover a folder
  read <path[:from[-to]]> ...        passages of many files at once
  impact <path> ...                  files that depend on these ones
  check                              which server answers, and how fast

Paths are relative to the project root. --in limits find, uses and lines to one or more folders; what else matches in
the rest of the project is named on an "outside --in" line.`;

const MAX_QUERIES = 20, MAX_RANGES = 50, BYTES = 262_144;
const TEST = /(^|\/)(tests?|__tests__|spec)\/|[._-](test|spec)\.[^/]+$|(^|\/)test_[^/]+\.py$/i;
const chunks = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
const clip = (text, size) => (text.length > size ? `${text.slice(0, size - 1)}…` : text);
/** Path relative to the project root, as Kimono names it; the root itself is ''. */
const clean = (path) => {
  const inside = path.startsWith(`${process.cwd()}/`) || path === process.cwd() ? path.slice(process.cwd().length + 1) : path;
  return inside.replace(/^(\.\/+)+/, '').replace(/\/+$/, '').replace(/^\.$/, '');
};

/** `root`: the project root, where the folders given after --in are looked for. */
export function parse(argv, root = process.cwd()) {
  const [command, ...rest] = argv, words = [], options = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--read' || a === '--help') options[a.slice(2)] = true;
    else if (a === '--in' || a === '--limit') {
      if (rest[i + 1] === undefined) throw new Error(`${a} needs a value.`);
      if (a === '--limit') options.limit = rest[++i];
      else {
        (options.in ??= []).push(...rest[++i].split(',').map(clean));
        while (rest[i + 1] && !rest[i + 1].startsWith('-') && existsSync(join(root, clean(rest[i + 1])))) options.in.push(clean(rest[++i])); // --in src ui
      }
    } else if (a.startsWith('--')) throw new Error(`Unknown option ${a}.`);
    else words.push(a);
  }
  if (options.in?.includes('')) delete options.in; // the root: the whole project
  if (options.limit !== undefined && !(Number.isInteger(options.limit = Number(options.limit)) && options.limit > 0 && options.limit <= 100)) throw new Error('--limit goes from 1 to 100.');
  return { command, words, options };
}

/** One answer per query, whatever the number of queries and the size of the answers. */
async function search(call, queries, options) {
  const all = [];
  for (let i = 0; i < queries.length;) {
    const part = queries.slice(i, i + MAX_QUERIES);
    const { searches = [] } = await call('aikido_search', { queries: part, maxBytes: BYTES, ...options });
    if (!searches.length) throw new Error('Kimono returned no answer for these queries.');
    const failed = searches.find((s) => s.error);
    if (failed) throw new Error(String(failed.error.message ?? failed.error));
    all.push(...searches);
    i += searches.length;
  }
  return all;
}

async function passages(call, ranges) {
  const found = [], errors = [];
  for (let rest = ranges; rest.length;) {
    const r = await call('aikido_file', { operation: 'ranges', ranges: rest.slice(0, MAX_RANGES), maxBytes: BYTES });
    found.push(...(r.passages ?? []));
    errors.push(...(r.errors ?? []));
    if (r.remaining?.length && !r.passages?.length && !r.errors?.length) throw new Error('A passage is too long to be read.');
    rest = [...(r.remaining ?? []), ...rest.slice(MAX_RANGES)];
  }
  return { found, errors };
}

/** Text of any line already read: `at(path, line)`. */
function index(found) {
  const lines = new Map();
  for (const p of found) p.content.split('\n').forEach((text, i) => lines.set(`${p.path}:${p.startLine + i}`, text));
  return (path, line) => lines.get(`${path}:${line}`);
}

/** Role of a file, from the comment or title it starts with. */
export function role(lines, size) {
  const text = [];
  let block = false, importing = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!text.length && (!line || /^(#!|['"]use |<\?php|---$|\/\*[\s*]*$|"""$)/.test(line))) { block ||= /^(\/\*|"""|---)/.test(line); continue; }
    if (!text.length && !block) {
      if (importing || /^(import|from|require|use|using)\b/.test(line)) { importing = !/(;|['"])\s*$/.test(line); continue; }
      if (/^(const|let|var) .*require\(/.test(line)) continue;
    }
    const comment = /^(\/\/+|\/\*+|\*|#+\s|--\s|<!--|""")/.test(line);
    if (!comment && !block) break;
    if (/^(\*\/|"""|---$)/.test(line)) break;
    const words = line.replace(/^(\/\/+|\/\*+|\*+|#+|--|<!--|""")\s?/, '').replace(/(\*\/|-->|""")$/, '').trim();
    if (words) text.push(words);
    if (/(\*\/|-->)$/.test(line)) break;
  }
  return clip(text.join(' '), size);
}

const heads = async (call, paths) => new Map((await Promise.all(chunks(paths, MAX_RANGES)
  .map((part) => passages(call, part.map((path) => ({ path, startLine: 1, endLine: 30 }))))))
  .flatMap(({ found }) => found.map((p) => [p.path, role(p.content.split('\n'), 400)])));

/** Files of the method and of the agent hosts: useful when asked for, never before the project's own. */
const METHOD = /^\.(aikido|claude|codex|cursor|github|kiro|roo|amazonq|agents|vscode)\//;
const last = (path) => (METHOD.test(path) ? 2 : TEST.test(path) ? 1 : 0);

/** Ranks of several wordings of the same question, merged; tests come after the code they check, the method after both. */
export function merge(searches) {
  const files = new Map();
  for (const s of searches) (s.results ?? []).forEach((r, rank) => {
    const f = files.get(r.path) ?? { path: r.path, score: 0, range: r.ranges[0], symbol: r.symbols?.[0] };
    f.score += 1 / (10 + rank);
    files.set(r.path, f);
  });
  return [...files.values()].sort((a, b) => last(a.path) - last(b.path) || b.score - a.score);
}

/** Stems of the words of a text: no accent, no case, `camelCase` and paths split. */
const stems = (text) => new Set((text.replace(/([a-z])([A-Z])/g, '$1 $2').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).map((w) => w.slice(0, 6)));

/** Files whose name and opening comment speak of the question move up: they say what the file is for. */
export function rankByRole(files, wordings, roles) {
  const texts = files.map((f) => stems(`${f.path.replace(/[/._-]/g, ' ')} ${roles.get(f.path) ?? ''}`));
  const weights = [...stems(wordings.join(' '))].map((w) => [w, Math.log(1 + files.length / (1 + texts.filter((t) => t.has(w)).length))]);
  const order = files.map((f, i) => [f, weights.reduce((n, [w, weight]) => n + (texts[i].has(w) ? weight : 0), 0)]).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  const bonus = new Map(order.map(([f], rank) => [f, wordings.length / (10 + rank)]));
  return [...files].sort((a, b) => last(a.path) - last(b.path) || b.score + (bonus.get(b) ?? 0) - a.score - (bonus.get(a) ?? 0));
}

/** Whether a path is in one of the folders given after --in. */
const within = (folders) => (path) => folders.some((f) => path === f || path.startsWith(`${f}/`));

async function find(call, questions, { in: folders = [undefined], limit = 3, read }) {
  const wordings = questions.map((q) => q.split('|').map((x) => x.trim()).filter(Boolean));
  // limited to folders, the whole project is searched too: a wrong folder must not pass for an absence
  const limited = folders[0] !== undefined, scopes = limited ? [...folders, undefined] : folders;
  const perFolder = await Promise.all(scopes.map((folder) => search(call, wordings.flat(), { mode: 'hybrid', limit: limited && !folder ? 15 : 60, snap: 'symbol', ...(folder ? { pathPrefix: folder } : {}) })));
  const answers = perFolder.flat();
  const merged = (parts) => {
    let i = 0;
    return wordings.map((w) => {
      const from = i;
      i += w.length;
      return merge(parts.flatMap((p) => p.slice(from, i)));
    });
  };
  const candidates = merged(perFolder.slice(0, folders.length)), whole = limited ? merged(perFolder.slice(-1)) : [];
  const roles = await heads(call, [...new Set([...candidates, ...whole].flat().map((h) => h.path))]);
  const inside = within(folders);
  const outside = whole.map((c, n) => rankByRole(c, wordings[n], roles).slice(0, limit).filter((h) => !inside(h.path)));
  const hits = candidates.map((c, n) => rankByRole(c, wordings[n], roles).slice(0, limit));
  const flat = hits.flat();
  const { found } = await passages(call, flat.map((h) => ({ path: h.path, startLine: h.range[0], endLine: h.range[0] })));
  const at = index(found);
  const out = answers.some((a) => a.status === 'partial') ? ['(part of the index is not ready: some answers come from the text only)'] : [];
  questions.forEach((q, n) => {
    out.push(`## ${n + 1}. ${q}`);
    if (!hits[n].length) out.push('nothing found');
    const others = outside[n] ?? [];
    for (const h of hits[n]) {
      const line = at(h.path, h.range[0])?.trim();
      out.push(`${h.path}:${h.range.join('-')}${roles.get(h.path) ? `  ${clip(roles.get(h.path), 200)}` : ''}${line && h.range[0] > 1 ? `\n    ${clip(line, 140)}` : ''}`);
    }
    if (others.length) out.push(`outside --in, among the best of the project: ${others.map((h) => `${h.path}:${h.range.join('-')}`).join(', ')}`);
  });
  if (read) out.push(await readAll(call, [...new Set(hits.flatMap((h) => (h[0] ? [`${h[0].path}:${h[0].range.join('-')}`] : [])))]));
  return out.join('\n');
}

/** Word boundary that counts accented letters as letters, as the server does. */
const EDGE = '(?:(?<![\\p{L}\\p{N}_])(?=[\\p{L}\\p{N}_])|(?<=[\\p{L}\\p{N}_])(?![\\p{L}\\p{N}_]))';

/** Complete list of `[path, line numbers]`: an answer cut by the server is asked again folder by folder, then in the file itself. */
async function complete(call, pattern, folder) {
  // Kimono ignores case when a pattern is in lower case: exact case is asked for, as the shown names are exact.
  const [s] = await search(call, [`(?-i)${pattern}`], { mode: 'regex', limit: 100, ...(folder ? { pathPrefix: folder } : {}) });
  if (!s.truncated) return (s.results ?? []).map((r) => [r.path, r.ranges.flatMap(([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => a + i))]);
  const children = (await tree(call, folder, 1)).map((c) => c.path);
  if (!children.length) {
    const { found } = await passages(call, [{ path: folder, startLine: 1, endLine: 1_000_000 }]);
    const shape = new RegExp(pattern.replaceAll('\\b', EDGE), 'u');
    return [[folder, found.flatMap((p) => p.content.split('\n').flatMap((text, i) => (shape.test(text) ? [p.startLine + i] : [])))]];
  }
  const parts = [];
  for (const group of chunks(children, 6)) parts.push(...await Promise.all(group.map((c) => complete(call, pattern, c))));
  return parts.flat();
}

async function tree(call, folder, depth) {
  const r = await call('aikido_structure', { format: 'text', limit: 50_000, ...(folder ? { path: folder } : {}), ...(depth ? { depth } : {}) });
  if (folder && (r.text ?? '').startsWith(`${folder.split('/').at(-1)} `)) return []; // a file, not a folder
  const out = [], stack = [];
  for (const line of (r.text ?? '').split('\n').filter(Boolean)) {
    const level = line.match(/^\s*/)[0].length;
    while (stack.length && stack.at(-1).level >= level) stack.pop();
    const name = line.trim(), dir = name.match(/^(.+)\/(?: \(\d+\))?$/);
    const file = dir ? undefined : name.match(/^(.+) \S+ [01] \d+$/)?.[1];
    const path = [folder, ...stack.map((s) => s.name), dir?.[1] ?? file].filter(Boolean).join('/');
    if (dir) stack.push({ level, name: dir[1] });
    if (dir ? depth : file) out.push({ path, dir: !!dir });
  }
  return out;
}

const literal = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const everywhere = async (call, pattern, folders = [undefined]) => {
  const found = new Map();
  for (const folder of folders) for (const [path, l] of await complete(call, pattern, folder)) found.set(path, l);
  return [...found];
};

/** One line on what a search limited by --in leaves out: files per folder at the root of the project. */
async function leftOut(call, pattern, folders) {
  if (!folders) return [];
  const inside = within(folders), count = new Map();
  const files = async (folder) => {
    const [s] = await search(call, [`(?-i)${pattern}`], { mode: 'regex', limit: 100, ...(folder ? { pathPrefix: folder } : {}) });
    return { cut: s.truncated, paths: (s.results ?? []).map((r) => r.path).filter((path) => !inside(path) && !METHOD.test(path)) };
  };
  const all = await files();
  if (!all.cut) for (const path of all.paths) {
    const place = path.includes('/') ? `${path.split('/')[0]}/` : path;
    count.set(place, (count.get(place) ?? 0) + 1);
  } else { // too many files for one answer: folder by folder
    const places = (await tree(call, undefined, 1)).filter(({ path }) => !inside(path) && !METHOD.test(`${path}/`));
    for (const group of chunks(places, 6)) for (const [place, { cut, paths }] of await Promise.all(group.map(async ({ path, dir }) => [dir ? `${path}/` : path, await files(path)]))) {
      if (paths.length) count.set(place, cut ? `${paths.length} or more` : paths.length);
      else if (cut) count.set(place, 'unchecked');
    }
  }
  return count.size ? [`outside --in: ${[...count].map(([place, n]) => (place.endsWith('/') ? `${place} (${n} ${n === 1 ? 'file' : 'files'})` : place)).join(', ')}`] : [];
}

async function uses(call, names, { in: folders }) {
  const out = [];
  for (const name of names) {
    const pattern = `${/^\w/.test(name) ? '\\b' : ''}${literal(name)}${/\w$/.test(name) ? '\\b' : ''}`;
    const found = await everywhere(call, pattern, folders);
    out.push(`## ${name}: ${found.reduce((n, [, l]) => n + l.length, 0)} lines in ${found.length} files`, ...found.map(([p, l]) => `${p}: ${l.join(' ')}`), ...await leftOut(call, pattern, folders));
  }
  return out.join('\n');
}

async function lines(call, patterns, { in: folders }) {
  const out = [];
  for (const pattern of patterns) {
    const found = await everywhere(call, pattern, folders);
    const at = index((await passages(call, found.flatMap(([path, l]) => l.map((n) => ({ path, startLine: n, endLine: n }))))).found);
    out.push(`## ${pattern}`, ...found.flatMap(([p, l]) => [p, ...l.map((n) => `  ${n}: ${clip((at(p, n) ?? '').trim(), 200)}`)]), ...await leftOut(call, pattern, folders));
  }
  return out.join('\n');
}

const PUBLIC = /^\s*(export\b|pub\b|public\b|module\.exports|exports\.)/;

async function map(call, targets) {
  const files = [...new Set((await Promise.all(targets.map(clean).map(async (t) => {
    const inside = (await tree(call, t).catch(() => [])).map((f) => f.path);
    return inside.length ? inside : [t];
  }))).flat())];
  const typings = (f) => /\.d\.[cm]?ts$/.test(f) && files.some((x) => x !== f && x.replace(/\.[cm]?[jt]sx?$/, '') === f.replace(/\.d\.[cm]?ts$/, ''));
  const code = files.filter((f) => !TEST.test(f) && !typings(f)), tests = files.filter((f) => TEST.test(f));
  const roles = await heads(call, code);
  const outlines = [];
  for (const group of chunks(code, 8)) outlines.push(...await Promise.all(group.map(async (path) => {
    const symbols = [];
    for (let offset = 0; offset != null;) {
      const r = await call('aikido_file', { operation: 'outline', path, limit: 100, offset, maxBytes: BYTES }).catch(() => ({}));
      symbols.push(...(r.symbols ?? []), ...(r.headings ?? []).map((h) => ({ name: h.title ?? h.text, startLine: h.startLine ?? h.line, heading: true })));
      offset = r.nextOffset ?? null;
    }
    return { path, symbols: symbols.filter((s) => s.startLine) };
  })));
  const at = index((await passages(call, outlines.flatMap(({ path, symbols }) => symbols.map((s) => ({ path, startLine: s.startLine, endLine: s.startLine }))))).found);
  const out = ['Line and signature of everything each file exports; "internal" when it exports nothing.'];
  for (const { path, symbols } of outlines) {
    out.push(`## ${path}${roles.get(path) ? `\n${clip(roles.get(path), 200)}` : ''}`);
    const shown = symbols.map((s) => ({ ...s, text: at(path, s.startLine) ?? s.name }));
    const open = shown.filter((s) => PUBLIC.test(s.text));
    if (!open.length && shown.some((s) => !s.heading)) out.push('internal');
    for (const s of open.length ? open : shown.filter((s) => s.heading || !/^\s/.test(s.text))) out.push(`  ${s.startLine}: ${clip(s.text.trim().replace(/^export (default )?/, ''), 110)}`);
  }
  if (tests.length) out.push(`## tests\n${tests.join(' ')}`);
  return out.join('\n');
}

async function readAll(call, targets) {
  const { found, errors } = await passages(call, targets.map((t) => {
    const [, path, from, to] = t.match(/^(.+?)(?::(\d+)(?:-(\d+))?)?$/);
    return { path: clean(path), startLine: Number(from ?? 1), endLine: Number(to ?? (from ? Number(from) + 39 : 1_000_000)) };
  }));
  return [...found.map((p) => `## ${p.path}:${p.startLine}-${p.endLine}\n${p.content}`), ...errors.map((e) => `## ${e.path}\n${e.error}`)].join('\n');
}

async function impact(call, targets) {
  const out = [];
  for (const path of targets.map(clean)) {
    // Imports give every dependent file; the default answer adds the functions concerned, without the guesses by name.
    const answers = await Promise.all([['imports', 'includes', 'links_to'], undefined].map((edge) => call('aikido_graph', { operation: 'impact', path, maxFiles: 100, ...(edge ? { edge } : {}) })));
    const files = new Map();
    for (const n of answers.flatMap((r) => r.nodes ?? []).filter((n) => !n.weak)) {
      const [file, symbol] = n.id.split('#');
      const f = files.get(file) ?? { depth: n.depth, symbols: new Set() };
      f.depth = Math.min(f.depth, n.depth);
      if (symbol) f.symbols.add(symbol);
      files.set(file, f);
    }
    const direct = [...files].filter(([, f]) => f.depth === 1), indirect = [...files].filter(([, f]) => f.depth > 1);
    out.push(`## ${path}: ${direct.length} direct, ${indirect.length} indirect${answers[0].truncated ? ' (list incomplete)' : ''}`,
      ...direct.map(([p, f]) => `${p}${f.symbols.size ? `: ${[...f.symbols].join(', ')}` : ''}`), ...(indirect.length ? [`indirect: ${indirect.map(([p]) => p).join(', ')}`] : []));
  }
  return out.join('\n');
}

async function check(call, _, __, server) {
  const start = performance.now();
  const [s] = await search(call, ['project'], { mode: 'hybrid', limit: 1 });
  return `Kimono answers (${server.kind}, from ${server.source}) in ${Math.round(performance.now() - start)} ms; meaning search ${s.status === 'partial' ? 'not ready: text only' : 'ready'}.`;
}

const COMMANDS = { find, uses, lines, map, read: readAll, impact, check };

export async function main(argv, print = console.log) {
  let server, missing;
  try { server = findServer(); } catch (e) { missing = e; }
  const { command, words, options } = parse(argv, server?.root);
  if (!command || options.help || command === 'help' || command === '--help') return print(HELP);
  if (!Object.hasOwn(COMMANDS, command)) throw new Error(`Unknown command ${command}.\n${HELP}`);
  if (!words.length && command !== 'check') throw new Error(`${command} needs at least one argument.\n${HELP}`);
  if (missing) throw missing;
  const link = await openServer(server);
  try {
    for (const folder of options.in ?? []) {
      if ((await tree(link.call, folder, 1).catch(() => [])).length) continue;
      const alone = await passages(link.call, [{ path: folder, startLine: 1, endLine: 1 }]);
      if (!alone.found.length) throw new Error(`--in ${folder}: no such folder or file in the index. Leave --in out to search the whole project.`);
    }
    print(await COMMANDS[command](link.call, words, options, server));
  } finally { await link.close(); }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(process.argv.slice(2)); } catch (e) { console.error(`kimono: ${e.message}`); process.exitCode = 1; }
}
