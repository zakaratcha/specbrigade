import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, lstatSync, readlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const SRC = join(ROOT, 'src');
export const CLI = join(SRC, 'cli.mjs');

export const ROLES = ['planner', 'spec-reviewer', 'implementer', 'reviewer'];
export const SKILLS = ['brigadier', 'archiver', 'foreman'];
export const APPS = ['claude', 'codex', 'cursor', 'opencode'];

/** Пустой временный каталог проекта. */
export function project() {
  return mkdtempSync(join(tmpdir(), 'specbrigade-'));
}

/** Запускает `specbrigade <args>` в каталоге проекта. */
export function run(cwd, ...args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8' });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

/** Устанавливает и падает, если установка не удалась. */
export function install(cwd, ...args) {
  const r = run(cwd, 'install', ...args);
  if (r.code !== 0) throw new Error(`install failed (${r.code}): ${r.err || r.out}`);
  return r;
}

export const path = (cwd, rel) => join(cwd, rel);
export const read = (cwd, rel) => readFileSync(join(cwd, rel), 'utf8');
export const exists = (cwd, rel) => existsSync(join(cwd, rel));
export const readYaml = (cwd, rel) => parse(read(cwd, rel));
export const srcYaml = (rel) => parse(readFileSync(join(SRC, rel), 'utf8'));
export const srcText = (rel) => readFileSync(join(SRC, rel), 'utf8');

export function write(cwd, rel, text) {
  mkdirSync(dirname(join(cwd, rel)), { recursive: true });
  writeFileSync(join(cwd, rel), text);
}

export function isSymlink(cwd, rel) {
  try { return lstatSync(join(cwd, rel)).isSymbolicLink(); } catch { return false; }
}

export const linkTarget = (cwd, rel) => readlinkSync(join(cwd, rel));

/** Пути, которые установка напечатала как созданные или изменённые. */
export function reported(out) {
  return out.split('\n').map((l) => l.trim()).filter((l) => /^(\.agents|\.claude|\.codex|\.cursor|\.opencode|openspec|\.gitignore)/.test(l));
}

export const roleConfig = (role) => `.agents/specbrigade/omnigent/${role}/config.yaml`;
export const localConfig = (role) => `.agents/specbrigade/omnigent.local/${role}/config.yaml`;
export const LOCAL_FILE = '.agents/specbrigade.local.yaml';
