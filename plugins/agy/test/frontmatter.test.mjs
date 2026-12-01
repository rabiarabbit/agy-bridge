// Run: node --test plugins/agy/test/frontmatter.test.mjs
//
// Claude Code reads agent and skill frontmatter as YAML and quietly ignores frontmatter it
// cannot parse. In 0.1.0 an unquoted ": " in the worker's description dropped every field
// (model, tools, omitClaudeMd, maxTurns), so the relay ran on the main session's model with
// every tool. These tests hold the files to YAML's rules for the forms they use (plain,
// quoted, and block scalars) and check the fields that matter.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// Reads flat `key: value` frontmatter. Throws where YAML would refuse the text or read it
// as something else.
function parseFrontmatter(text) {
  const lines = text.replace(/\r/g, '').split('\n');
  if (lines[0] !== '---') throw new Error('no frontmatter');
  const end = lines.indexOf('---', 1);
  if (end < 0) throw new Error('the frontmatter is not closed');
  const fields = {};
  for (let i = 1; i < end; i++) {
    if (!lines[i].trim()) continue;
    const m = /^([A-Za-z][\w-]*):(?: +(.*))?$/.exec(lines[i]);
    if (!m) throw new Error(`line ${i + 1}: not a "key: value" line`);
    const [, key, raw = ''] = m;
    if (key in fields) throw new Error(`line ${i + 1}: "${key}" appears twice`);
    if (/^[>|][+-]?$/.test(raw)) {
      const body = [];
      while (i + 1 < end && (/^\s/.test(lines[i + 1]) || !lines[i + 1].trim())) body.push(lines[++i].trim());
      if (!body.some(Boolean)) throw new Error(`line ${i + 1}: empty block value`);
      fields[key] = raw[0] === '>' ? body.filter(Boolean).join(' ') : body.join('\n').trim();
    } else {
      fields[key] = scalar(raw, i + 1);
    }
  }
  return fields;
}

function scalar(raw, line) {
  if (raw.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/.test(raw)) throw new Error(`line ${line}: unclosed single-quoted value`);
    return raw.slice(1, -1).replace(/''/g, "'");
  }
  if (raw.startsWith('"')) {
    if (!/^"(?:[^"\\]|\\.)*"$/.test(raw)) throw new Error(`line ${line}: unclosed double-quoted value`);
    return JSON.parse(raw);
  }
  if (/: | #/.test(raw) || raw.endsWith(':')) {
    throw new Error(`line ${line}: a plain value may not contain ": " or " #"; quote it or use a >- block`);
  }
  if (/^[,[\]{}#&*!|>%@`]|^[-?:](?: |$)/.test(raw)) {
    throw new Error(`line ${line}: a plain value may not start with "${raw[0]}"`);
  }
  if (raw === 'true' || raw === 'false') return raw === 'true';
  if (/^\d+$/.test(raw)) return Number(raw);
  return raw;
}

test('the worker frontmatter parses and keeps its settings', () => {
  const fm = parseFrontmatter(read('agents/worker.md'));
  assert.equal(fm.name, 'worker');
  assert.equal(fm.tools, 'Bash');
  assert.equal(fm.model, 'haiku');
  assert.equal(fm.omitClaudeMd, true);
  assert.equal(fm.maxTurns, 40);
  assert.match(fm.description, /^Delegate a self-contained task/);
  assert.match(fm.description, /"answer: \.\.\.", "cancel"\)\.$/);
});

test('every agent and skill frontmatter parses', () => {
  const files = [
    ...fs.readdirSync(path.join(ROOT, 'agents')).filter((f) => f.endsWith('.md')).map((f) => `agents/${f}`),
    ...fs.readdirSync(path.join(ROOT, 'skills')).map((d) => `skills/${d}/SKILL.md`),
  ];
  for (const file of files) {
    const fm = parseFrontmatter(read(file));
    assert.ok(fm.name, `${file}: name`);
    assert.ok(String(fm.description ?? '').length > 20, `${file}: description`);
  }
});

test('an unquoted ": " is refused, as YAML refuses it', () => {
  const broken = '---\nname: worker\ndescription: reply "answer: ..." later\nmodel: haiku\n---\n';
  assert.throws(() => parseFrontmatter(broken), /may not contain ": "/);
  const fixed = '---\nname: worker\ndescription: >-\n  reply "answer: ..."\n  later\nmodel: haiku\n---\n';
  assert.deepEqual(parseFrontmatter(fixed), { name: 'worker', description: 'reply "answer: ..." later', model: 'haiku' });
});
