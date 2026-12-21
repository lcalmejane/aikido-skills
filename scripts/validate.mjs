#!/usr/bin/env node
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SAFE_NAME = /^[a-z0-9][a-z0-9-]*$/;
const SAFE_PATH = /^(?!\/)(?!.*\.\.)[A-Za-z0-9._/-]+$/;
const LAYOUTS = new Set(['skills-dir', 'plugin-marketplace']);
const REFERENCE_LAYOUTS = new Set([...LAYOUTS, 'root-skills', 'repo-root']);
const ZDR_STATUSES = new Set(['verified', 'conditional', 'no', 'unknown']);
const RECOMMENDATIONS = new Set(['install', 'review-install', 'integrate-aikido']);
const COMMIT = /^[a-f0-9]{40}$/;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isText(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 2000;
}

function isName(value) {
  return typeof value === 'string' && SAFE_NAME.test(value);
}

function isHttpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

function isDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.valueOf()) && date.toISOString().startsWith(value);
}

function validateQualifications(root, qualifications, catalog, sources, errors) {
  if (!isRecord(qualifications) || qualifications.schemaVersion !== 1) {
    errors.push('qualifications.json: schemaVersion must be 1');
    return;
  }
  if (!Array.isArray(qualifications.categories) || !Array.isArray(qualifications.tags) ||
      !Array.isArray(qualifications.referenceSources) || !Array.isArray(qualifications.skills) || !Array.isArray(qualifications.references)) {
    errors.push('qualifications.json: categories, tags, referenceSources, skills and references must be arrays');
    return;
  }
  function collectLabels(items, kind) {
    const ids = new Set();
    for (const item of items) {
      if (!isRecord(item) || !isName(item.id) ||
          !isRecord(item.labels) || !isText(item.labels.en) || !isText(item.labels.fr)) {
        errors.push(`qualifications.json: invalid ${kind}`);
        continue;
      }
      if (ids.has(item.id)) errors.push(`qualifications.json: duplicate ${kind} ${item.id}`);
      ids.add(item.id);
    }
    return ids;
  }
  const categories = collectLabels(qualifications.categories, 'category');
  const tags = collectLabels(qualifications.tags, 'tag');
  const catalogEntries = new Map((Array.isArray(catalog?.skills) ? catalog.skills : []).map((skill) => [skill.name, skill]));
  const sourceEntries = new Map((Array.isArray(sources?.sources) ? sources.sources : []).map((source) => [source.id, source]));
  for (const source of qualifications.referenceSources) {
    if (!isRecord(source) || !isName(source.id) ||
        !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\.git$/.test(source.repo ?? '') ||
        !REFERENCE_LAYOUTS.has(source.layout) || !Array.isArray(source.roots) || !source.roots.length ||
        !source.roots.every((path) => typeof path === 'string' && SAFE_PATH.test(path)) ||
        ['root-skills', 'repo-root'].includes(source.layout) && (source.roots.length !== 1 || source.roots[0] !== '.')) {
      errors.push('qualifications.json: invalid reference source');
      continue;
    }
    if (sourceEntries.has(source.id)) errors.push(`qualifications.json: duplicate source ${source.id}`);
    else sourceEntries.set(source.id, source);
  }
  function validateCommon(item, label, thirdParty) {
    if (!Array.isArray(item.categories) || item.categories.length === 0 ||
        item.categories.some((category) => !categories.has(category)) || new Set(item.categories).size !== item.categories.length) {
      errors.push(`${label}: invalid categories`);
    }
    const iconPath = isName(item.icon) ? join(root, 'icons', `${item.icon}.svg`) : null;
    if (!iconPath || !existsSync(iconPath) || !lstatSync(iconPath).isFile()) errors.push(`${label}: unknown icon`);
    if (!RECOMMENDATIONS.has(item.recommendation) || thirdParty && item.recommendation === 'install') {
      errors.push(`${label}: invalid recommendation`);
    }
    if (!isRecord(item.zdr) || !ZDR_STATUSES.has(item.zdr.status)) {
      errors.push(`${label}: invalid ZDR status`);
    } else {
      const zdr = item.zdr;
      if (zdr.llmProjectDataTransfer !== undefined &&
          !['yes', 'unknown'].includes(zdr.llmProjectDataTransfer) ||
          zdr.llmProjectDataTransfer === 'yes' && zdr.status !== 'no') {
        errors.push(`${label}: LLM project data transfer requires non-ZDR status`);
      }
      if (zdr.status !== 'unknown' &&
          (!isText(zdr.scope) || !isHttpsUrl(zdr.evidence) || !isDate(zdr.checkedAt) ||
          !COMMIT.test(zdr.revision ?? '') || thirdParty && zdr.revision !== item.commit ||
          zdr.status === 'conditional' && !isText(zdr.conditions))) {
        errors.push(`${label}: ZDR qualification requires scope, evidence, date, revision and conditional requirements`);
      }
    }
  }
  const ids = new Set();
  const origins = new Set();
  const covered = new Set();
  for (const skill of qualifications.skills) {
    if (!isRecord(skill)) {
      errors.push('qualifications.json: invalid skill');
      continue;
    }
    const label = `qualifications.json skill ${skill.id ?? '(missing id)'}`;
    if (typeof skill.id !== 'string' || !/^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/.test(skill.id)) {
      errors.push(`${label}: invalid id`);
    } else {
      if (ids.has(skill.id)) errors.push(`${label}: duplicate id`);
      ids.add(skill.id);
    }
    if (!isName(skill.name)) errors.push(`${label}: invalid name`);
    let origin;
    if (skill.source === 'catalog') {
      if (skill.id !== `aikido/${skill.name}` || !catalogEntries.has(skill.name)) errors.push(`${label}: unknown catalog skill or mismatched id`);
      covered.add(skill.name);
      origin = `catalog:${skill.name}`;
    } else {
      const source = sourceEntries.get(skill.source);
      if (!source || typeof skill.id !== 'string' || skill.id.split('/')[0] !== skill.source) errors.push(`${label}: unknown source or mismatched id`);
      const parts = typeof skill.path === 'string' ? skill.path.split('/') : [];
      const validPath = typeof skill.path === 'string' && SAFE_PATH.test(skill.path) && Array.isArray(source?.roots) && source.roots.some((sourceRoot) => {
        if (source.layout === 'root-skills') return sourceRoot === '.' && skill.path === skill.name;
        if (source.layout === 'repo-root') return sourceRoot === '.' && skill.path === '.';
        if (!skill.path.startsWith(`${sourceRoot}/`)) return false;
        const tail = skill.path.slice(sourceRoot.length + 1).split('/');
        return source.layout === 'skills-dir'
          ? tail.length === 1 && tail[0] === skill.name
          : source.layout === 'plugin-marketplace' && tail.length === 3 && tail[1] === 'skills' && tail[2] === skill.name;
      });
      if (!validPath || skill.path !== '.' && parts.some((part) => !part || part === '.')) errors.push(`${label}: invalid source path`);
      if (!COMMIT.test(skill.commit ?? '')) errors.push(`${label}: external commit must be a full lowercase Git SHA`);
      if (!isText(skill.description) || !isText(skill.license)) errors.push(`${label}: external description and license are required`);
      origin = `${skill.source}:${skill.path}`;
    }
    if (origins.has(origin)) errors.push(`${label}: duplicate origin`);
    origins.add(origin);
    if (!Array.isArray(skill.tags) || skill.tags.some((tag) => !tags.has(tag)) || new Set(skill.tags).size !== skill.tags.length) {
      errors.push(`${label}: invalid tags`);
    }
    if (skill.source !== 'catalog' && Array.isArray(skill.tags) && skill.tags.includes('universal') && skill.recommendation !== 'integrate-aikido') {
      errors.push(`${label}: universal third-party skills must be considered for integration`);
    }
    if (skill.requirements !== undefined && !isText(skill.requirements)) errors.push(`${label}: invalid requirements`);
    validateCommon(skill, label, skill.source !== 'catalog');
  }
  for (const name of catalogEntries.keys()) {
    if (!covered.has(name)) errors.push(`qualifications.json: missing catalog skill ${name}`);
  }
  const referenceIds = new Set();
  for (const item of qualifications.references) {
    if (!isRecord(item)) {
      errors.push('qualifications.json: invalid reference');
      continue;
    }
    const label = `qualifications.json reference ${item.id ?? '(missing id)'}`;
    if (!isName(item.id) || referenceIds.has(item.id)) errors.push(`${label}: invalid or duplicate id`);
    referenceIds.add(item.id);
    const validOrigin = item.kind === 'bundled-skill'
      ? isHttpsUrl(item.url) && item.repo === undefined && item.path === undefined && item.commit === undefined
      : /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\.git$/.test(item.repo ?? '') &&
        typeof item.path === 'string' && SAFE_PATH.test(item.path) && COMMIT.test(item.commit ?? '');
    if (!isText(item.name) || !isText(item.description) || !isText(item.license) ||
        !['instructions', 'plugin', 'tool', 'collection', 'bundled-skill'].includes(item.kind) || !validOrigin) {
      errors.push(`${label}: invalid reference metadata`);
    }
    if (item.kind === 'instructions' && item.recommendation !== 'integrate-aikido') {
      errors.push(`${label}: general instructions must be considered for integration`);
    }
    validateCommon(item, label, true);
  }
}

export function validateRepository(root = ROOT) {
  const errors = [];
  const readJson = (file) => {
    try {
      return JSON.parse(readFileSync(join(root, file), 'utf8'));
    } catch (error) {
      errors.push(`${file}: ${error.message}`);
      return null;
    }
  };

  const catalog = readJson('catalog.json');
  if (catalog) {
    if (catalog.schemaVersion !== 1) errors.push('catalog.json: schemaVersion must be 1');
    const names = new Set();
    for (const skill of catalog.skills ?? []) {
      const label = `catalog.json skill ${skill.name}`;
      if (!SAFE_NAME.test(skill.name ?? '')) errors.push(`${label}: invalid name`);
      if (names.has(skill.name)) errors.push(`${label}: duplicate name`);
      names.add(skill.name);
      if (!skill.description || !skill.version) errors.push(`${label}: description and version are required`);
      if (skill.install !== undefined) {
        const tool = skill.install;
        if (skill.path !== undefined || !isRecord(tool) || !isName(tool.tool) || !isText(tool.package) ||
            !/^\d+\.\d+\.\d+$/.test(tool.minVersion ?? '') || typeof tool.command !== 'string' || !tool.command.startsWith(`${tool.tool} `)) {
          errors.push(`${label}: install needs tool, package, minVersion and a command run by that tool, and no path`);
        }
        continue;
      }
      if (!SAFE_PATH.test(skill.path ?? '')) {
        errors.push(`${label}: unsafe path`);
        continue;
      }
      const file = join(root, skill.path, 'SKILL.md');
      if (!existsSync(file)) {
        errors.push(`${label}: ${skill.path}/SKILL.md is missing`);
        continue;
      }
      const text = readFileSync(file, 'utf8');
      if (!new RegExp(`^name:\\s*${skill.name}\\s*$`, 'm').test(text)) errors.push(`${label}: front matter name differs`);
      if (text.split('\n').length > 500) errors.push(`${label}: SKILL.md exceeds 500 lines`);
    }
  }

  const sources = readJson('sources.json');
  if (sources) {
    if (sources.schemaVersion !== 1) errors.push('sources.json: schemaVersion must be 1');
    const ids = new Set();
    for (const source of sources.sources ?? []) {
      const label = `sources.json source ${source.id}`;
      if (!SAFE_NAME.test(source.id ?? '')) errors.push(`${label}: invalid id`);
      if (ids.has(source.id)) errors.push(`${label}: duplicate id`);
      ids.add(source.id);
      if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\.git$/.test(source.repo ?? '')) errors.push(`${label}: repo must be an https GitHub .git URL`);
      if (!LAYOUTS.has(source.layout)) errors.push(`${label}: unknown layout`);
      if (!Array.isArray(source.roots) || source.roots.length === 0 || !source.roots.every((p) => SAFE_PATH.test(p))) errors.push(`${label}: invalid roots`);
      if (source.trust !== 'third-party') errors.push(`${label}: trust must be third-party`);
    }
  }
  const qualifications = readJson('qualifications.json');
  if (qualifications) validateQualifications(root, qualifications, catalog, sources, errors);
  return errors;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const errors = validateRepository();
  if (errors.length > 0) {
    process.stderr.write(`${errors.join('\n')}\n`);
    process.exit(1);
  }
  process.stdout.write('catalog.json, sources.json and qualifications.json are valid\n');
}
