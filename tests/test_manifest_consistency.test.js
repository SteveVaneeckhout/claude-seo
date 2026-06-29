/**
 * Tests that the plugin's manifest and user-visible docs claim counts that
 * match reality on disk. Ported from test_manifest_consistency.py.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const PLUGIN_JSON = path.join(REPO_ROOT, '.claude-plugin', 'plugin.json');
const MARKETPLACE_JSON = path.join(REPO_ROOT, '.claude-plugin', 'marketplace.json');
const CITATION_CFF = path.join(REPO_ROOT, 'CITATION.cff');

function countSkillDirs() {
  const skillsDir = path.join(REPO_ROOT, 'skills');
  return fs.readdirSync(skillsDir).filter(name => {
    const d = path.join(skillsDir, name);
    return fs.statSync(d).isDirectory() && fs.existsSync(path.join(d, 'SKILL.md'));
  }).length;
}

function countAgentFiles() {
  const agentsDir = path.join(REPO_ROOT, 'agents');
  return fs.readdirSync(agentsDir).filter(name =>
    name.endsWith('.md') && name.startsWith('seo-')
  ).length;
}

function extractCount(text, unit) {
  const m = text.match(new RegExp(`(\\d+)\\s+${unit.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  if (!m) throw new Error(`No '${unit}' count claim found in text`);
  return parseInt(m[1], 10);
}

function extractSection(text, heading) {
  const pattern = new RegExp(`^## ${heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b.*?(?=^## |\\Z)`, 'ms');
  const m = text.match(pattern);
  return m ? m[0] : '';
}

function extractFrontmatter(text) {
  const m = text.match(/^---\s*\n(.*?)\n---\s*\n/s);
  return m ? m[1] : '';
}

describe('plugin.json manifest', () => {
  test('skill count matches disk', () => {
    const plugin = JSON.parse(fs.readFileSync(PLUGIN_JSON, 'utf8'));
    const claimed = extractCount(plugin.description, 'sub-skills');
    const actual = countSkillDirs();
    assert.equal(claimed, actual,
      `plugin.json description claims ${claimed} sub-skills but disk has ${actual}`);
  });

  test('description fits registry limit (< 500 chars)', () => {
    const plugin = JSON.parse(fs.readFileSync(PLUGIN_JSON, 'utf8'));
    assert.ok(plugin.description.length < 500,
      `plugin.json description length ${plugin.description.length} exceeds 500`);
  });

  test('subagent count matches disk', () => {
    const plugin = JSON.parse(fs.readFileSync(PLUGIN_JSON, 'utf8'));
    const claimed = extractCount(plugin.description, 'sub-agents');
    const actual = countAgentFiles();
    assert.equal(claimed, actual,
      `plugin.json description claims ${claimed} sub-agents but disk has ${actual}`);
  });
});

describe('marketplace.json', () => {
  test('skill count matches plugin.json', () => {
    const plugin = JSON.parse(fs.readFileSync(PLUGIN_JSON, 'utf8'));
    const marketplace = JSON.parse(fs.readFileSync(MARKETPLACE_JSON, 'utf8'));
    const pluginCount = extractCount(plugin.description, 'sub-skills');
    const marketCount = extractCount(marketplace.plugins[0].description, 'sub-skills');
    assert.equal(pluginCount, marketCount,
      `plugin.json claims ${pluginCount} sub-skills, marketplace.json claims ${marketCount}`);
  });

  test('subagent count matches plugin.json', () => {
    const plugin = JSON.parse(fs.readFileSync(PLUGIN_JSON, 'utf8'));
    const marketplace = JSON.parse(fs.readFileSync(MARKETPLACE_JSON, 'utf8'));
    const pluginCount = extractCount(plugin.description, 'sub-agents');
    const marketCount = extractCount(marketplace.plugins[0].description, 'sub-agents');
    assert.equal(pluginCount, marketCount,
      `plugin.json claims ${pluginCount} sub-agents, marketplace.json claims ${marketCount}`);
  });

  test('metadata.description includes both counts matching plugin.json', () => {
    const plugin = JSON.parse(fs.readFileSync(PLUGIN_JSON, 'utf8'));
    const mp = JSON.parse(fs.readFileSync(MARKETPLACE_JSON, 'utf8'));
    const desc = mp.metadata.description;
    const pluginSkills = extractCount(plugin.description, 'sub-skills');
    const pluginAgents = extractCount(plugin.description, 'sub-agents');
    const descSkills = extractCount(desc, 'sub-skills');
    const descAgents = extractCount(desc, 'sub-agents');
    assert.equal(descSkills, pluginSkills);
    assert.equal(descAgents, pluginAgents);
  });

  test('plugin entry author parities plugin.json', () => {
    const plugin = JSON.parse(fs.readFileSync(PLUGIN_JSON, 'utf8'));
    const mp = JSON.parse(fs.readFileSync(MARKETPLACE_JSON, 'utf8'));
    const pAuthor = plugin.author;
    const mAuthor = mp.plugins[0].author;
    for (const field of ['name', 'email', 'url']) {
      assert.ok(pAuthor[field], `plugin.json author.${field} must be non-empty`);
      assert.equal(mAuthor[field], pAuthor[field],
        `marketplace plugin entry author.${field} ${mAuthor[field]} != plugin.json ${pAuthor[field]}`);
    }
  });
});

describe('canonical phrasing', () => {
  test('README, CLAUDE.md, AGENTS.md reference canonical sub-skills count', () => {
    const plugin = JSON.parse(fs.readFileSync(PLUGIN_JSON, 'utf8'));
    const canonicalCount = extractCount(plugin.description, 'sub-skills');
    const targetPhrase = `${canonicalCount} sub-skills`;
    const errors = [];
    for (const filename of ['README.md', 'CLAUDE.md', 'AGENTS.md']) {
      const filePath = path.join(REPO_ROOT, filename);
      const head = fs.readFileSync(filePath, 'utf8').split('\n').slice(0, 120).join('\n');
      if (!head.includes(targetPhrase)) {
        errors.push(`${filename} does not reference '${targetPhrase}' in first 120 lines`);
      }
    }
    assert.deepEqual(errors, []);
  });

  test('canonical math adds up (breakdown sums to headline count)', () => {
    const plugin = JSON.parse(fs.readFileSync(PLUGIN_JSON, 'utf8'));
    const desc = plugin.description;
    const headlineMatch = desc.match(/(\d+)\s+sub-skills\s+\(([^)]+)\)/);
    assert.ok(headlineMatch, "plugin.json description must use canonical 'N sub-skills (...)' phrasing");
    const headline = parseInt(headlineMatch[1], 10);
    const breakdown = headlineMatch[2];
    const parts = [...breakdown.matchAll(/(\d+)\s+(?:core|orchestrator|framework|extension)/g)]
      .map(m => parseInt(m[1], 10));
    assert.equal(parts.reduce((a, b) => a + b, 0), headline,
      `breakdown ${breakdown} sums to ${parts.reduce((a, b) => a + b, 0)} but headline claims ${headline}`);
  });
});

describe('version triangulation', () => {
  test('plugin.json version equals CITATION.cff version', () => {
    const plugin = JSON.parse(fs.readFileSync(PLUGIN_JSON, 'utf8'));
    const citationText = fs.readFileSync(CITATION_CFF, 'utf8');
    const m = citationText.match(/^version:\s*(\S+)/m);
    assert.ok(m, 'CITATION.cff has no version: line');
    assert.equal(plugin.version, m[1],
      `plugin.json version is ${plugin.version} but CITATION.cff has ${m[1]}`);
  });

  test('plugin.json version equals package.json version', () => {
    const plugin = JSON.parse(fs.readFileSync(PLUGIN_JSON, 'utf8'));
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(plugin.version, pkg.version,
      `plugin.json version is ${plugin.version} but package.json has ${pkg.version}`);
  });

  test('install.sh REPO_TAG matches plugin version', () => {
    const plugin = JSON.parse(fs.readFileSync(PLUGIN_JSON, 'utf8'));
    const expectedTag = `v${plugin.version}`;
    const shText = fs.readFileSync(path.join(REPO_ROOT, 'install.sh'), 'utf8');
    const shMatch = shText.match(/REPO_TAG="\$\{CLAUDE_SEO_TAG:-([^}]+)\}"/);
    assert.ok(shMatch, 'install.sh has no recognizable REPO_TAG default');
    assert.equal(shMatch[1], expectedTag,
      `install.sh default tag is ${shMatch[1]} but plugin.json is at ${plugin.version}`);
  });
});

describe('orchestrator SKILL.md consistency', () => {
  test('Sub-Skills list matches skills/ directory', () => {
    const text = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'seo', 'SKILL.md'), 'utf8');
    const section = extractSection(text, 'Sub-Skills');
    const listedList = [...section.matchAll(/^\d+\.\s+\*\*(seo-[a-z-]+)\*\*/gm)].map(m => m[1]);
    assert.equal(listedList.length, new Set(listedList).size,
      `Duplicate entries in Sub-Skills list: ${listedList.filter((n, i) => listedList.indexOf(n) !== i)}`);
    const listed = new Set(listedList);
    const skillsDir = path.join(REPO_ROOT, 'skills');
    const onDisk = new Set(fs.readdirSync(skillsDir).filter(name => {
      const d = path.join(skillsDir, name);
      return fs.statSync(d).isDirectory() && fs.existsSync(path.join(d, 'SKILL.md'));
    }));
    const expected = new Set([...onDisk].filter(n => n !== 'seo'));
    const missingFromList = [...expected].filter(n => !listed.has(n)).sort();
    const extraInList = [...listed].filter(n => !expected.has(n)).sort();
    assert.deepEqual(missingFromList, [],
      `Skills on disk not in list: ${missingFromList}. Extra in list: ${extraInList}`);
    assert.deepEqual(extraInList, [],
      `Extra in list not on disk: ${extraInList}`);
  });

  test('Subagents list matches agents/ directory', () => {
    const text = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'seo', 'SKILL.md'), 'utf8');
    const section = extractSection(text, 'Subagents');
    const listedList = [...section.matchAll(/^- `(seo-[a-z-]+)`/gm)].map(m => m[1]);
    assert.equal(listedList.length, new Set(listedList).size,
      `Duplicate entries in Subagents list`);
    const listed = new Set(listedList);
    const agentsDir = path.join(REPO_ROOT, 'agents');
    const onDisk = new Set(fs.readdirSync(agentsDir)
      .filter(f => f.endsWith('.md') && f.startsWith('seo-'))
      .map(f => f.replace(/\.md$/, '')));
    const missingFromList = [...onDisk].filter(n => !listed.has(n)).sort();
    const extraInList = [...listed].filter(n => !onDisk.has(n)).sort();
    assert.deepEqual(missingFromList, [],
      `Agents on disk not in list: ${missingFromList}. Extra: ${extraInList}`);
    assert.deepEqual(extraInList, [],
      `Extra in list not on disk: ${extraInList}`);
  });
});

describe('SKILL.md metadata.version', () => {
  test('every SKILL.md metadata.version matches plugin.json (with community allowlist)', () => {
    const COMMUNITY_OVERRIDES = { 'seo-content-brief': '1.0.0' };
    const plugin = JSON.parse(fs.readFileSync(PLUGIN_JSON, 'utf8'));
    const expectedDefault = plugin.version;
    const errors = [];

    const globSkills = (dir) => {
      if (!fs.existsSync(dir)) return [];
      return fs.readdirSync(dir)
        .map(name => path.join(dir, name, 'SKILL.md'))
        .filter(p => fs.existsSync(p));
    };

    const candidates = [
      ...globSkills(path.join(REPO_ROOT, 'skills')),
      ...fs.existsSync(path.join(REPO_ROOT, 'extensions'))
        ? fs.readdirSync(path.join(REPO_ROOT, 'extensions')).flatMap(ext => {
            const skillsPath = path.join(REPO_ROOT, 'extensions', ext, 'skills');
            return fs.existsSync(skillsPath) ? globSkills(skillsPath) : [];
          })
        : [],
    ];

    for (const skillMd of candidates) {
      const skillName = path.basename(path.dirname(skillMd));
      const rel = path.relative(REPO_ROOT, skillMd);
      const text = fs.readFileSync(skillMd, 'utf8');
      const fm = extractFrontmatter(text);
      if (!fm) { errors.push(`${rel} has no YAML frontmatter block`); continue; }
      const m = fm.match(/^  version:\s*"([^"]+)"/m);
      if (!m) { errors.push(`${rel} has no metadata.version in frontmatter`); continue; }
      const expected = COMMUNITY_OVERRIDES[skillName] ?? expectedDefault;
      if (m[1] !== expected) {
        errors.push(`${rel}: version is ${m[1]}, expected ${expected}`);
      }
    }

    assert.deepEqual(errors, [],
      `Skill metadata.version drift:\n  ${errors.join('\n  ')}`);
  });
});

describe('reference files', () => {
  test('every skills/*/references/*.md file is cited somewhere in the repo', () => {
    const skillsDir = path.join(REPO_ROOT, 'skills');
    const refFiles = [];
    for (const skill of fs.readdirSync(skillsDir)) {
      const refsDir = path.join(skillsDir, skill, 'references');
      if (!fs.existsSync(refsDir)) continue;
      for (const f of fs.readdirSync(refsDir)) {
        if (f.endsWith('.md')) refFiles.push(path.join(refsDir, f));
      }
    }
    if (refFiles.length === 0) return;

    const searchPaths = [
      ...fs.readdirSync(skillsDir).map(s => path.join(skillsDir, s, 'SKILL.md')).filter(p => fs.existsSync(p)),
      ...fs.readdirSync(path.join(REPO_ROOT, 'agents')).filter(f => f.endsWith('.md')).map(f => path.join(REPO_ROOT, 'agents', f)),
      ...fs.existsSync(path.join(REPO_ROOT, 'docs'))
        ? fs.readdirSync(path.join(REPO_ROOT, 'docs')).filter(f => f.endsWith('.md')).map(f => path.join(REPO_ROOT, 'docs', f))
        : [],
      ...['README.md', 'CHANGELOG.md', 'CLAUDE.md', 'AGENTS.md', 'CONTRIBUTING.md']
        .map(f => path.join(REPO_ROOT, f)).filter(p => fs.existsSync(p)),
      ...refFiles,
    ];

    const textByPath = new Map(searchPaths.filter(p => fs.existsSync(p)).map(p => [p, fs.readFileSync(p, 'utf8')]));
    const orphans = [];

    for (const ref of refFiles) {
      const slug = path.basename(ref, '.md');
      const filename = path.basename(ref);
      const wikilink = `[[${slug}]]`;
      let found = false;
      for (const [otherPath, text] of textByPath) {
        if (otherPath === ref) continue;
        if (text.includes(filename) || text.includes(wikilink)) { found = true; break; }
      }
      if (!found) orphans.push(path.relative(REPO_ROOT, ref));
    }

    assert.deepEqual(orphans, [],
      `Orphan reference files (not cited anywhere):\n  ${orphans.join('\n  ')}`);
  });
});
