import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateRepository } from '../scripts/validate.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function withCopy(mutate) {
  const dir = mkdtempSync(join(tmpdir(), 'aikido-skills-'));
  try {
    for (const item of ['catalog.json', 'sources.json', 'qualifications.json', 'icons', 'skills']) cpSync(join(ROOT, item), join(dir, item), { recursive: true });
    mutate(dir);
    return validateRepository(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('repository is valid', () => {
  assert.deepEqual(validateRepository(ROOT), []);
});

test('catalog entry without SKILL.md is rejected', () => {
  const errors = withCopy((dir) => {
    const file = join(dir, 'catalog.json');
    const catalog = JSON.parse(readFileSync(file, 'utf8'));
    catalog.skills[0].path = 'skills/missing';
    writeFileSync(file, JSON.stringify(catalog));
  });
  assert.match(errors.join('\n'), /SKILL\.md is missing/);
});

test('a skill delivered by its tool needs a full install entry and no path', () => {
  const errors = withCopy((dir) => {
    const file = join(dir, 'catalog.json');
    const catalog = JSON.parse(readFileSync(file, 'utf8'));
    const delivered = catalog.skills.find((skill) => skill.install);
    delivered.path = 'skills/tameshigiri';
    delivered.install.command = 'npx something install';
    writeFileSync(file, JSON.stringify(catalog));
  });
  assert.match(errors.join('\n'), /install needs tool, package, minVersion and a command run by that tool, and no path/);
});

test('unsafe catalog path and non-https source are rejected', () => {
  const errors = withCopy((dir) => {
    const catalogFile = join(dir, 'catalog.json');
    const catalog = JSON.parse(readFileSync(catalogFile, 'utf8'));
    catalog.skills[0].path = '../outside';
    writeFileSync(catalogFile, JSON.stringify(catalog));
    const sourcesFile = join(dir, 'sources.json');
    const sources = JSON.parse(readFileSync(sourcesFile, 'utf8'));
    sources.sources[0].repo = 'git@github.com:anthropics/skills.git';
    writeFileSync(sourcesFile, JSON.stringify(sources));
  });
  assert.match(errors.join('\n'), /unsafe path/);
  assert.match(errors.join('\n'), /https GitHub/);
});

function mutateQualifications(dir, mutate) {
  const file = join(dir, 'qualifications.json');
  const qualifications = JSON.parse(readFileSync(file, 'utf8'));
  mutate(qualifications);
  writeFileSync(file, JSON.stringify(qualifications));
}

test('rejects invalid classification and unsupported ZDR claims', () => {
  const errors = withCopy((dir) => mutateQualifications(dir, (qualifications) => {
    const skill = qualifications.skills[0];
    skill.categories = ['not-a-category'];
    skill.icon = '../unsafe';
    skill.zdr = { status: 'verified' };
  }));
  assert.match(errors.join('\n'), /invalid categories/);
  assert.match(errors.join('\n'), /unknown icon/);
  assert.match(errors.join('\n'), /ZDR qualification requires/);
});

test('accepts a source-qualified external skill and rejects unsafe or unpinned origins', () => {
  const external = {
    id: 'anthropics-skills/example', name: 'example', source: 'anthropics-skills',
    path: 'skills/example', commit: 'a'.repeat(40), description: 'Example', license: 'unknown',
    categories: ['learning', 'code'], tags: [], icon: 'code', recommendation: 'review-install', zdr: { status: 'unknown' },
  };
  assert.deepEqual(withCopy((dir) => mutateQualifications(dir, (q) => q.skills.push(external))), []);
  const errors = withCopy((dir) => mutateQualifications(dir, (q) => {
    q.skills.push({ ...external, path: '../example', commit: 'main' });
  }));
  assert.match(errors.join('\n'), /invalid source path/);
  assert.match(errors.join('\n'), /external commit/);
});

test('requires distinct identities and origins and tracks the qualified ZDR revision', () => {
  const external = {
    id: 'anthropics-skills/example', name: 'example', source: 'anthropics-skills',
    path: 'skills/example', commit: 'a'.repeat(40), description: 'Example', license: 'unknown',
    categories: ['learning'], tags: [], icon: 'code', recommendation: 'review-install',
    zdr: { status: 'conditional', scope: 'Skill files only', evidence: 'https://example.com/evidence',
      checkedAt: '2026-11-22', revision: 'b'.repeat(40) },
  };
  const errors = withCopy((dir) => mutateQualifications(dir, (q) => {
    q.skills.push(external, { ...external });
  }));
  assert.match(errors.join('\n'), /duplicate id/);
  assert.match(errors.join('\n'), /duplicate origin/);
  assert.match(errors.join('\n'), /ZDR qualification requires/);
});

test('allows same-named external skills from distinct sources and a supported ZDR claim', () => {
  const revision = 'a'.repeat(40);
  const external = {
    id: 'anthropics-skills/example', name: 'example', source: 'anthropics-skills',
    path: 'skills/example', commit: revision, description: 'Example', license: 'unknown',
    categories: ['learning'], tags: [], icon: 'code', recommendation: 'review-install',
    zdr: { status: 'conditional', scope: 'Skill files only', evidence: 'https://example.com/evidence',
      checkedAt: '2026-11-22', revision, conditions: 'Local execution only' },
  };
  const marketplace = {
    ...external, id: 'claude-plugins-official/example', source: 'claude-plugins-official',
    path: 'plugins/plugin/skills/example', zdr: { status: 'unknown' },
  };
  assert.deepEqual(withCopy((dir) => mutateQualifications(dir, (q) => q.skills.push(external, marketplace))), []);
});

test('universal external skills must be marked for integration', () => {
  const errors = withCopy((dir) => mutateQualifications(dir, (q) => {
    const skill = q.skills.find((entry) => entry.id === 'ponytail/ponytail');
    skill.recommendation = 'review-install';
  }));
  assert.match(errors.join('\n'), /universal third-party skills must be considered for integration/);
});

test('reference sources and non-skill references must have valid provenance', () => {
  const errors = withCopy((dir) => mutateQualifications(dir, (q) => {
    q.referenceSources[0].repo = 'https://example.com/not-github.git';
    q.references[0].path = '../CLAUDE.md';
    q.references[0].recommendation = 'review-install';
  }));
  assert.match(errors.join('\n'), /invalid reference source/);
  assert.match(errors.join('\n'), /invalid reference metadata/);
  assert.match(errors.join('\n'), /general instructions must be considered for integration/);
});

test('root-level reference skills accept only their own directory', () => {
  const errors = withCopy((dir) => mutateQualifications(dir, (q) => {
    const skill = q.skills.find((entry) => entry.id === 'gstack/office-hours');
    skill.path = 'other/office-hours';
    q.referenceSources.find((source) => source.id === 'gstack').roots = ['other'];
  }));
  assert.match(errors.join('\n'), /invalid reference source/);
  assert.match(errors.join('\n'), /invalid source path/);
});

test('collections are references, not published skills', () => {
  assert.deepEqual(withCopy((dir) => mutateQualifications(dir, (q) => {
    q.references.push({
      id: 'example-collection', name: 'Example collection', kind: 'collection',
      repo: 'https://github.com/example/collection.git', path: 'README.md',
      commit: 'a'.repeat(40), license: 'unknown', description: 'Example collection',
      categories: ['marketing'], icon: 'code', recommendation: 'review-install',
      zdr: { status: 'unknown' },
    });
  })), []);
  const errors = withCopy((dir) => mutateQualifications(dir, (q) => {
    q.references.find((entry) => entry.kind === 'collection').recommendation = 'install';
  }));
  assert.match(errors.join('\n'), /invalid recommendation/);
});

test('repository-root skills cannot refer to a different directory', () => {
  const errors = withCopy((dir) => mutateQualifications(dir, (q) => {
    q.skills.find((entry) => entry.id === 'humanizer/humanizer').path = 'humanizer';
  }));
  assert.match(errors.join('\n'), /invalid source path/);
});

test('known project data sent to any LLM is not classified ZDR', () => {
  const errors = withCopy((dir) => mutateQualifications(dir, (q) => {
    q.skills.find((entry) => entry.id === 'aikido/local-designer').zdr.status = 'verified';
  }));
  assert.match(errors.join('\n'), /LLM project data transfer requires non-ZDR status/);
});

test('bundled skills require an official HTTPS reference, not a fabricated Git origin', () => {
  const errors = withCopy((dir) => mutateQualifications(dir, (q) => {
    const reference = q.references.find((entry) => entry.kind === 'bundled-skill');
    reference.url = 'http://example.com/skill';
    reference.commit = 'a'.repeat(40);
  }));
  assert.match(errors.join('\n'), /invalid reference metadata/);
});
