#!/usr/bin/env node
// specbrigade install — раскладывает бригаду в проект. Устройство: docs/layout.md.
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync,
  rmSync, symlinkSync, writeFileSync, unlinkSync, rmdirSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';

const SRC = dirname(fileURLToPath(import.meta.url));
const APPS = ['claude', 'codex', 'cursor', 'opencode'];
const SKILLS = ['brigadier', 'archiver', 'foreman'];
const HARNESS = { claude: 'claude-native', codex: 'codex-native', cursor: 'cursor-native' };
const PERMISSIONS = ['no-prompts', 'ask'];
// Уровни рассуждений, которые Omnigent 0.23 принимает у харнеса (omnigent/util/reasoning_effort.py).
const REASONING = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
};
const ROLE_KEYS = ['harness', 'model', 'reasoning', 'permissions'];
const LOCAL_FILE = '.agents/specbrigade.local.yaml';
const LOCAL_DIR = '.agents/specbrigade/omnigent.local';
const GITIGNORE = [LOCAL_FILE, `${LOCAL_DIR}/`, '.agents/plans/'];

class UsageError extends Error {}

const USAGE = 'использование: specbrigade install [--apps <список>] [--no-link] [--schema <имя>]';
const HELP = `${USAGE}

Раскладывает specbrigade в текущий проект.

  --apps <список>  приложения для симлинков скиллов через запятую: ${APPS.join(', ')} (по умолчанию все)
  --no-link        не создавать симлинки скиллов
  --schema <имя>   встроить артефакты в существующую схему openspec/schemas/<имя>/ вместо своей
  -h, --help       эта справка
`;

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (command !== 'install') throw new UsageError(USAGE);
  const opts = { apps: APPS, link: true, schema: null };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--no-link') opts.link = false;
    else if (a === '--apps') {
      opts.apps = (rest[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      const unknown = opts.apps.filter((x) => !APPS.includes(x));
      if (unknown.length || !opts.apps.length) throw new UsageError(`неизвестное приложение: ${unknown.join(', ') || '(пусто)'}; доступны ${APPS.join(', ')}`);
    } else if (a === '--schema') {
      opts.schema = rest[++i];
      if (!opts.schema) throw new UsageError('--schema: укажите имя схемы');
    } else throw new UsageError(`неизвестный параметр: ${a}`);
  }
  return opts;
}

const srcText = (rel) => readFileSync(join(SRC, rel), 'utf8');

function listFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? listFiles(join(dir, e.name)).map((f) => join(e.name, f)) : [e.name]);
}

function readYamlFile(file, label) {
  let doc;
  try { doc = parse(readFileSync(file, 'utf8')); } catch (e) { throw new UsageError(`${label}: некорректный YAML: ${e.message.split('\n')[0]}`); }
  return doc;
}

/** Настройки ролей: значения по умолчанию, поверх них — локальный файл. */
function resolveRoles(cwd) {
  const defaults = parse(srcText('defaults.yaml')).roles;
  const localPath = join(cwd, LOCAL_FILE);
  if (!existsSync(localPath)) return { defaults, overridden: {} };
  const local = readYamlFile(localPath, LOCAL_FILE) ?? {};
  if (typeof local !== 'object' || Array.isArray(local)) throw new UsageError(`${LOCAL_FILE}: ожидается объект с ключом roles`);
  for (const key of Object.keys(local)) if (key !== 'roles') throw new UsageError(`${LOCAL_FILE}: неизвестный ключ «${key}»`);
  if (local.roles != null && (typeof local.roles !== 'object' || Array.isArray(local.roles))) throw new UsageError(`${LOCAL_FILE}: roles — объект с ролями`);
  const overridden = {};
  for (const [role, over] of Object.entries(local.roles ?? {})) {
    const where = `${LOCAL_FILE}: роль ${role}`;
    if (!defaults[role]) throw new UsageError(`${LOCAL_FILE}: неизвестная роль «${role}»; доступны ${Object.keys(defaults).join(', ')}`);
    if (!over || typeof over !== 'object' || Array.isArray(over)) throw new UsageError(`${where}: ожидается объект с полями`);
    for (const key of Object.keys(over)) if (!ROLE_KEYS.includes(key)) throw new UsageError(`${where}: неизвестное поле «${key}»; доступны ${ROLE_KEYS.join(', ')}`);
    const merged = { ...defaults[role], ...over };
    if (!HARNESS[merged.harness]) throw new UsageError(`${where}: неизвестный харнес «${merged.harness}»; доступны ${Object.keys(HARNESS).join(', ')}`);
    if (!PERMISSIONS.includes(merged.permissions)) throw new UsageError(`${where}: неизвестный режим прав «${merged.permissions}»; доступны ${PERMISSIONS.join(', ')}`);
    if (merged.harness === 'cursor') {
      if (over.reasoning !== undefined) throw new UsageError(`${where}: у харнеса cursor нет поля reasoning, уровень задаётся в имени модели`);
      delete merged.reasoning;
    } else if (merged.reasoning !== undefined && !REASONING[merged.harness].includes(merged.reasoning)) {
      throw new UsageError(`${where}: неизвестный уровень рассуждений «${merged.reasoning}» для харнеса ${merged.harness}; доступны ${REASONING[merged.harness].join(', ')}`);
    }
    if (!merged.model || typeof merged.model !== 'string') throw new UsageError(`${where}: не задана модель`);
    overridden[role] = merged;
  }
  return { defaults, overridden };
}

function omnigentConfig(role, s) {
  const config = { harness: HARNESS[s.harness] };
  const noPrompts = s.permissions === 'no-prompts';
  if (s.harness === 'claude') config.permission_mode = noPrompts ? 'bypassPermissions' : 'auto';
  if (s.harness === 'codex') config.permission_mode = noPrompts ? 'full-access' : 'approve-for-me';
  if (s.harness === 'cursor' && noPrompts) config.yolo = true;
  const executor = { type: 'omnigent', model: s.model };
  if (s.reasoning) executor.reasoning_effort = s.reasoning;
  executor.config = config;
  return stringify({
    spec_version: 1,
    name: `specbrigade-${role}`,
    description: `Роль ${role} бригады specbrigade. Вызывается только бригадиром.`,
    executor,
    prompt: `Прочитай \`.agents/specbrigade/roles/${role}.md\` и следуй ему как system prompt.\n`,
  });
}

/** Проверки, которые OpenSpec 2.1.1 делает при загрузке схемы (core/artifact-graph). Возвращает список ошибок. */
function schemaErrors(doc) {
  const errors = [];
  const str = (v) => typeof v === 'string' && v.length > 0;
  if (!str(doc.name)) errors.push('нет name');
  if (!Number.isSafeInteger(doc.version) || doc.version < 1) errors.push('version — целое число больше нуля');
  if (doc.description !== undefined && typeof doc.description !== 'string') errors.push('description — строка');
  if (doc.artifacts.length > 1000) errors.push('артефактов больше 1000');
  const relPath = (v) => str(v) && !/^([\\/]|[A-Za-z]:)/.test(v) && !v.split(/[\\/]+/).includes('..') && !v.includes('\0');
  const ids = new Set();
  for (const [i, a] of doc.artifacts.entries()) {
    const where = `артефакт ${a?.id ?? `№${i + 1}`}`;
    if (!a || typeof a !== 'object' || Array.isArray(a)) { errors.push(`${where}: не объект`); continue; }
    if (!str(a.id)) errors.push(`${where}: нет id`);
    else if (ids.has(a.id)) errors.push(`${where}: id повторяется`);
    else ids.add(a.id);
    for (const key of ['generates', 'template']) {
      if (!str(a[key])) errors.push(`${where}: нет ${key}`);
      else if (!relPath(a[key])) errors.push(`${where}: ${key} — относительный путь без «..»`);
    }
    if (typeof a.description !== 'string') errors.push(`${where}: нет description`);
    if (a.instruction !== undefined && typeof a.instruction !== 'string') errors.push(`${where}: instruction — строка`);
    if (a.requires !== undefined && !(Array.isArray(a.requires) && a.requires.every(str))) errors.push(`${where}: requires — список id`);
  }
  if (errors.length) return errors;
  for (const a of doc.artifacts) for (const req of a.requires ?? []) if (!ids.has(req)) errors.push(`артефакт ${a.id}: requires ссылается на несуществующий ${req}`);
  for (const req of doc.apply?.requires ?? []) if (!ids.has(req)) errors.push(`apply.requires ссылается на несуществующий ${req}`);
  const byId = new Map(doc.artifacts.map((a) => [a.id, a]));
  const state = new Map();
  const visit = (id) => {
    if (state.get(id) === 'done') return false;
    if (state.get(id) === 'active') return true;
    state.set(id, 'active');
    const cyclic = (byId.get(id)?.requires ?? []).some(visit);
    state.set(id, 'done');
    return cyclic;
  };
  if (doc.artifacts.some((a) => visit(a.id))) errors.push('в requires есть цикл');
  return errors;
}

/** Схема OpenSpec: своя целиком или доопределение чужой. */
function schemaFiles(cwd, name) {
  const files = new Map();
  const templates = listFiles(join(SRC, 'schema/templates'));
  if (!name) {
    files.set('openspec/schemas/specbrigade/schema.yaml', srcText('schema/schema.yaml'));
    for (const t of templates) files.set(`openspec/schemas/specbrigade/templates/${t}`, srcText(`schema/templates/${t}`));
    return files;
  }
  const rel = `openspec/schemas/${name}/schema.yaml`;
  if (!existsSync(join(cwd, rel))) throw new UsageError(`схема «${name}» не найдена: нет ${rel}`);
  const doc = readYamlFile(join(cwd, rel), `схема «${name}»`);
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.artifacts)) throw new UsageError(`схема «${name}»: нет списка artifacts в ${rel}`);
  if (!doc.artifacts.every((a) => a && typeof a === 'object' && typeof a.id === 'string')) throw new UsageError(`схема «${name}»: у каждого артефакта в ${rel} должен быть id`);
  const own = parse(srcText('schema/schema.yaml'));
  const artifacts = doc.artifacts.map((a) => own.artifacts.find((o) => o.id === a?.id) ?? a);
  for (const o of own.artifacts) if (!artifacts.some((a) => a?.id === o.id)) artifacts.push(o);
  const merged = { ...doc, artifacts, apply: own.apply };
  const errors = schemaErrors(merged);
  if (!errors.length) {
    const dir = join(cwd, `openspec/schemas/${name}/templates`);
    const outside = (base, path) => { const rel = relative(base, path); return isAbsolute(rel) || rel.split(sep)[0] === '..'; };
    const norm = (path) => path.split(/[\\/]+/).filter((part) => part && part !== '.').join('/');
    const packaged = new Set(templates.map(norm));
    for (const a of artifacts) {
      if (own.artifacts.includes(a) || packaged.has(norm(a.template))) continue;
      const file = join(dir, a.template);
      if (!existsSync(file)) errors.push(`артефакт ${a.id}: нет шаблона templates/${a.template}`);
      else if (outside(realpathSync(dir), realpathSync(file))) errors.push(`артефакт ${a.id}: шаблон templates/${a.template} ведёт за пределы templates/`);
    }
  }
  if (errors.length) throw new UsageError(`схема «${name}» после встраивания артефактов specbrigade некорректна (${rel}):\n  ${errors.join('\n  ')}`);
  files.set(rel, stringify(merged));
  for (const t of templates) files.set(`openspec/schemas/${name}/templates/${t}`, srcText(`schema/templates/${t}`));
  return files;
}

function plan(cwd, opts) {
  const { defaults, overridden } = resolveRoles(cwd);
  const files = new Map();
  for (const role of Object.keys(defaults)) {
    files.set(`.agents/specbrigade/roles/${role}.md`, srcText(`roles/${role}.md`));
    files.set(`.agents/specbrigade/omnigent/${role}/config.yaml`, omnigentConfig(role, defaults[role]));
  }
  for (const [role, s] of Object.entries(overridden)) files.set(`${LOCAL_DIR}/${role}/config.yaml`, omnigentConfig(role, s));
  for (const skill of SKILLS) {
    for (const f of listFiles(join(SRC, 'skills', skill))) files.set(`.agents/skills/${skill}/${f}`, srcText(`skills/${skill}/${f}`));
  }
  for (const [k, v] of schemaFiles(cwd, opts.schema)) files.set(k, v);
  const keepIfExists = new Map();
  if (!opts.schema) keepIfExists.set('openspec/config.yaml', srcText('openspec-config.yaml'));
  const links = new Map();
  if (opts.link) for (const app of opts.apps) for (const skill of SKILLS) links.set(`.${app}/skills/${skill}`, `../../.agents/skills/${skill}`);
  const stale = [];
  const localDir = join(cwd, LOCAL_DIR);
  if (existsSync(localDir)) {
    for (const role of Object.keys(defaults)) {
      const rel = `${LOCAL_DIR}/${role}/config.yaml`;
      if (!overridden[role] && existsSync(join(cwd, rel))) stale.push(rel);
    }
  }
  return { files, keepIfExists, links, stale };
}

function apply(cwd, { files, keepIfExists, links, stale }) {
  const changed = [];
  const warnings = [];
  const writeFile = (rel, text) => {
    const abs = join(cwd, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
    changed.push(rel);
  };
  for (const [rel, text] of files) {
    const abs = join(cwd, rel);
    let st = null;
    try { st = lstatSync(abs); } catch { /* нет */ }
    // Свой файл, подменённый симлинком, заменяется файлом: запись через симлинк испортила бы чужой файл.
    if (st?.isSymbolicLink()) { unlinkSync(abs); writeFile(rel, text); }
    else if (!st || readFileSync(abs, 'utf8') !== text) writeFile(rel, text);
  }
  for (const [rel, text] of keepIfExists) if (!existsSync(join(cwd, rel))) writeFile(rel, text);
  for (const [rel, target] of links) {
    const abs = join(cwd, rel);
    let st = null;
    try { st = lstatSync(abs); } catch { /* нет */ }
    if (st?.isSymbolicLink() && readlinkSync(abs) === target) continue;
    if (st && !st.isSymbolicLink()) { warnings.push(`${rel}: уже существует и это не симлинк, оставлено как есть`); continue; }
    if (st) unlinkSync(abs);
    mkdirSync(dirname(abs), { recursive: true });
    symlinkSync(target, abs);
    changed.push(rel);
  }
  const removed = [];
  for (const rel of stale) {
    rmSync(join(cwd, rel), { force: true });
    try { rmdirSync(dirname(join(cwd, rel))); } catch { /* в папке есть что-то ещё */ }
    removed.push(rel);
  }
  try { rmdirSync(join(cwd, LOCAL_DIR)); } catch { /* не пустая или нет */ }
  const gi = join(cwd, '.gitignore');
  const current = existsSync(gi) ? readFileSync(gi, 'utf8') : '';
  const missing = GITIGNORE.filter((l) => !current.split('\n').includes(l));
  if (missing.length) {
    writeFileSync(gi, current + (current && !current.endsWith('\n') ? '\n' : '') + missing.join('\n') + '\n');
    changed.push('.gitignore');
  }
  return { changed, removed, warnings };
}

function main() {
  const cwd = resolve(process.cwd());
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) { console.log(HELP); return; }
  try {
    const opts = parseArgs(argv);
    const { changed, removed, warnings } = apply(cwd, plan(cwd, opts));
    for (const w of warnings) console.error(`предупреждение: ${w}`);
    console.log(changed.length ? `Создано или изменено (${changed.length}):` : 'Всё уже актуально.');
    for (const rel of changed) console.log(relative(cwd, join(cwd, rel)));
    for (const rel of removed) console.log(`удалено: ${rel}`);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    console.error(`specbrigade: ${e.message}`);
    process.exitCode = 1;
  }
}

main();
