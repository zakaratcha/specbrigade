#!/usr/bin/env node
// Связь прораба с бригадирами через локальный API Omnigent. Зависимостей нет.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const BASE = (process.env.OMNIGENT_URL ?? 'http://127.0.0.1:6767').replace(/\/+$/, '');
const POLL_MS = Number(process.env.FOREMAN_POLL_MS ?? 15000);
// Между концом хода роли и пробуждением бригадира проходит время, поэтому тишина должна продержаться.
const QUIET_POLLS = 4;
// Omnigent сам ждёт терминал роли 30 секунд и только потом сообщает о сбое.
const START_POLLS = 16;
const START_TRIES = 3;
// Встроенная проверка среды сама отклоняет вызов без ответа примерно через две минуты, и роль идёт дальше.
// Человек нужен, только если запрос провисел дольше.
const REQUEST_GRACE_MS = Number(process.env.FOREMAN_REQUEST_GRACE_MS ?? 180000);
const REQUEST_CHARS = 4000;
const BUSY = new Set(['running', 'waiting', 'launching', 'starting', 'queued']);
// claude на секунды пропадает из PATH, когда обновляет сам себя.
const RETRYABLE = new Set(['harness_not_configured', 'runner_unavailable']);
// Терминал не показал строку ввода: сообщение не доставлено, повтор проходит.
const NOT_DELIVERED = /terminal did not become ready/;
const retryable = (e) => RETRYABLE.has(e.code) || NOT_DELIVERED.test(e.message ?? '');
const HARNESS = {
  claude: { harness: 'claude-native', model: 'claude-sonnet-5-5', effort: 'medium', args: ['--permission-mode', 'bypassPermissions'] },
  cursor: { harness: 'cursor-native', model: 'grok-4.7-medium', effort: null, args: ['--yolo'] },
};

const HELP = `использование: node omnigent.mjs <команда>

  start <файл-брифа> [--title <имя>] [--harness claude|cursor] [--model <модель>] [--effort <уровень>]
      запустить нового бригадира с задачей из файла; печатает ID сессии
  send <id> <текст> | send <id> --file <файл>
      ответить бригадиру
  wait <id> [--minutes <n>] [--past-request]
      дождаться, пока бригадир и роли закончат, и напечатать последний ответ (по умолчанию 8 минут).
      Запрос к человеку прерывает ожидание, только если висит дольше 3 минут: до этого он может закрыться сам.
      --past-request — о запросе, который висит сейчас, человек уже знает: ждать, пока его закроют, и дальше
  status <id>
      состояние бригадира и ролей и последний ответ, без ожидания; запрос к человеку виден сразу, без выдержки
  stop <id>
      остановить сессии бригадира и его ролей

Первая строка вывода wait и status — «СОСТОЯНИЕ: …»: ответ готов, ещё работает, ждёт человека, сбой.`;

class Failure extends Error {}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const link = (id) => `${BASE}/c/${id}`;

async function api(method, path, body) {
  let res;
  try {
    res = await fetch(`${BASE}/v1${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(60000),
    });
  } catch (e) {
    throw Object.assign(new Failure(`Omnigent не отвечает (${BASE}): ${e.cause?.code ?? e.message}`), { offline: true });
  }
  const text = await res.text();
  if (!res.ok) throw Object.assign(new Failure(`${method} ${path}: HTTP ${res.status} ${text.slice(0, 500)}`), { status: res.status });
  return text ? JSON.parse(text) : {};
}

const list = (d) => (Array.isArray(d) ? d : d.data ?? d.hosts ?? []);
const session = (id) => api('GET', `/sessions/${id}?include_items=false`);
const children = async (id) => list(await api('GET', `/sessions/${id}/child_sessions`));
const items = async (id, limit = 50) => list(await api('GET', `/sessions/${id}/items?order=desc&limit=${limit}`));
const textOf = (it) => (it.content ?? []).map((c) => c.text ?? '').join('');

async function ensureServer() {
  try { await api('GET', '/sessions?limit=1'); return; } catch (e) { if (!e.offline) throw e; }
  if (process.env.OMNIGENT_URL) throw new Failure(`Omnigent не отвечает по адресу из OMNIGENT_URL: ${BASE}`);
  execFileSync('omnigent', ['start', '--no-open', '--non-interactive'], { stdio: 'ignore', timeout: 90000 });
  await api('GET', '/sessions?limit=1');
}

async function findHost() {
  const online = list(await api('GET', '/hosts')).filter((h) => h.status === 'online');
  const host = online.find((h) => h.name === hostname()) ?? (online.length === 1 ? online[0] : null);
  if (!host) throw new Failure(`в Omnigent нет подключённой машины ${hostname()}: выполните omnigent start`);
  return host.host_id;
}

/** Ждёт, пока сообщение начнёт обрабатываться. Возвращает код ошибки запуска или null. */
async function launchError(id, known) {
  for (let i = 0; i < START_POLLS; i++) {
    await sleep(Math.min(POLL_MS, 3000));
    const fresh = (await items(id, 10)).filter((it) => !known.has(it.id));
    const error = fresh.find((it) => it.type === 'error');
    if (error) return error;
    if (fresh.some((it) => it.role === 'assistant' || it.type === 'function_call')) return null;
    if (BUSY.has((await session(id)).status)) return null;
  }
  return { code: 'not_started', message: 'сообщение отправлено, но ход не начался' };
}

async function post(id, text) {
  for (let attempt = 1; ; attempt++) {
    const known = new Set((await items(id, 10)).map((it) => it.id));
    await api('POST', `/sessions/${id}/events`, {
      type: 'message',
      data: { role: 'user', content: [{ type: 'input_text', text }] },
    });
    const error = await launchError(id, known);
    if (!error) return;
    // Повторяется только сбой до начала хода: роль это сообщение не видела.
    if (!retryable(error) || attempt === START_TRIES) throw new Failure(`${link(id)}: ${error.code}: ${error.message}`);
    await sleep(POLL_MS);
  }
}

async function start(file, opts) {
  const preset = HARNESS[opts.harness ?? 'claude'];
  if (!preset) throw new Failure(`неизвестный харнес «${opts.harness}»; доступны ${Object.keys(HARNESS).join(', ')}`);
  const brief = readFileSync(resolve(file), 'utf8').trim();
  if (!brief) throw new Failure(`${file}: бриф пустой`);
  await ensureServer();
  const agent = list(await api('GET', '/agents')).find((a) => a.name === `${preset.harness}-ui`);
  if (!agent) throw new Failure(`в Omnigent нет агента ${preset.harness}-ui`);
  const effort = opts.effort ?? preset.effort;
  const created = await api('POST', '/sessions', {
    agent_id: agent.id,
    host_id: await findHost(),
    workspace: process.cwd(),
    title: opts.title ?? brief.split('\n')[0].slice(0, 80),
    model_override: opts.model ?? preset.model,
    ...(effort ? { reasoning_effort: effort } : {}),
    terminal_launch_args: preset.args,
  });
  console.log(`ID: ${created.id}\nСессия: ${link(created.id)}`);
  // Файлом, а не «/brigadier»: навык закрыт для вызова моделью, и команда иногда заканчивается отказом.
  await post(created.id, `Прочитай \`.agents/skills/brigadier/SKILL.md\` и работай по нему.\n\n${brief}`);
}

/** Что просят разрешить: инструмент и команда целиком. Опасная часть бывает в конце длинной команды. */
function permissionText(e) {
  const preview = String(e.params?.content_preview ?? '');
  const call = /^([\w.-]+)\((\{.*\})\)$/s.exec(preview);
  let text = preview || e.params?.message || JSON.stringify(e);
  if (call) {
    try {
      const input = JSON.parse(call[2]);
      text = `${call[1]}: ${typeof input.command === 'string' ? input.command : JSON.stringify(input)}`;
    } catch { /* превью обрезано сервером: печатаем как есть */ }
  }
  return text.length > REQUEST_CHARS ? `${text.slice(0, REQUEST_CHARS)}… (обрезано)` : text;
}

/** Запрос, на который может ответить только человек: разрешение или виджет с вопросом. */
async function humanRequest(s) {
  const [pending] = s.pending_elicitations ?? [];
  if (pending) return { key: pending.elicitation_id ?? JSON.stringify(pending), text: `запрос разрешения: ${permissionText(pending)}` };
  const [last] = await items(s.id, 1);
  const asking = last?.type === 'function_call' && last.name === 'AskUserQuestion' && Date.now() / 1000 - last.created_at > 60;
  return asking ? { key: last.id, text: `вопрос виджетом: ${String(last.arguments).slice(0, REQUEST_CHARS)}` } : null;
}

async function look(id) {
  // В списке дочерних сессий статуса нет, он есть только у самой сессии.
  const all = [{ ...(await session(id)), id, title: 'бригадир' }];
  for (const c of await children(id)) all.push({ ...(await session(c.id)), id: c.id, title: c.title });
  let human = null;
  // С конца: запрос роли виден и у бригадира, а отвечать на него нужно в сессии роли.
  for (const s of all.toReversed()) {
    const request = await humanRequest(s);
    if (request) { human = { session: s, ...request }; break; }
  }
  return { all, human, busy: all.some((s) => BUSY.has(s.status)) };
}

async function report(id, state, seen, closed = []) {
  console.log(`СОСТОЯНИЕ: ${state}`);
  for (const s of seen.all) console.log(`- ${s.title ?? s.id}: ${s.status} — ${link(s.id)}`);
  if (seen.human) console.log(`\nЗапрос к человеку: ${link(seen.human.session.id)}\n${seen.human.text}`);
  for (const text of closed) console.log(`\nЗапрос закрыт, пока шло ожидание:\n${text}`);
  const recent = await items(id);
  const reply = recent.find((it) => it.type === 'message' && it.role === 'assistant');
  const error = recent.find((it) => it.type === 'error');
  if (error && (!reply || recent.indexOf(error) < recent.indexOf(reply))) console.log(`\nОшибка: ${error.code}: ${error.message}`);
  console.log(`\n--- последний ответ бригадира ---\n${reply ? textOf(reply) : '(ответа ещё нет)'}`);
}

const stateOf = (seen) => {
  if (seen.human) return 'ждёт человека';
  if (seen.busy) return 'ещё работает';
  return seen.all.some((s) => s.status === 'failed') ? 'сбой' : 'ответ готов';
};

async function wait(id, minutes, pastRequest) {
  const end = Date.now() + minutes * 60000;
  let quiet = 0;
  let offline = 0;
  let seen;
  // Запрос, о котором человек уже знает (--past-request): на нём ожидание не прерывается.
  let known;
  // Запрос, который висит сейчас, и когда он замечен.
  let open = null;
  const closed = [];
  const overdue = () => open && (open.key === known ? Date.now() >= end : Date.now() - open.since >= REQUEST_GRACE_MS);
  for (;;) {
    try {
      seen = await look(id);
      offline = 0;
    } catch (e) {
      // Сервер могли перезапустить: сдаёмся, только если он молчит несколько проверок подряд.
      if (!e.offline || ++offline >= QUIET_POLLS) throw e;
      quiet = 0;
      await sleep(POLL_MS);
      continue;
    }
    const key = seen.human?.key ?? null;
    if (known === undefined) known = pastRequest ? key : null;
    if (open && open.key !== key) { closed.push(open.text); open = null; }
    if (key && !open) open = { key, text: seen.human.text, since: Date.now() };
    if (overdue()) break;
    quiet = seen.busy || open ? 0 : quiet + 1;
    if (quiet >= QUIET_POLLS || Date.now() >= end) break;
    await sleep(POLL_MS);
  }
  const settled = overdue() || quiet >= QUIET_POLLS;
  await report(id, settled ? stateOf(seen) : 'ещё работает', seen, closed);
}

async function stop(id) {
  for (const s of [...(await children(id)), { id }]) {
    await api('POST', `/sessions/${s.id}/events`, { type: 'stop_session', data: {} });
    console.log(`остановлена: ${link(s.id)}`);
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      title: { type: 'string' }, harness: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' },
      file: { type: 'string' }, minutes: { type: 'string' }, 'past-request': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, target, ...rest] = positionals;
  if (values.help || !command) { console.log(HELP); return; }
  if (!['start', 'send', 'wait', 'status', 'stop'].includes(command)) throw new Failure(`неизвестная команда: ${command}\n\n${HELP}`);
  if (!target) throw new Failure(`${command}: ${command === 'start' ? 'укажите файл брифа' : 'укажите ID сессии'}`);
  if (command === 'start') return start(target, values);
  if (command === 'send') {
    const text = values.file ? readFileSync(resolve(values.file), 'utf8').trim() : rest.join(' ').trim();
    if (!text) throw new Failure('send: пустое сообщение');
    if (BUSY.has((await session(target)).status)) throw new Failure('бригадир выполняет ход: сначала дождитесь ответа (wait)');
    await post(target, text);
    console.log('отправлено');
    return;
  }
  if (command === 'wait') {
    const minutes = Number(values.minutes ?? 8);
    if (!(minutes > 0)) throw new Failure('--minutes: число больше нуля');
    return wait(target, minutes, values['past-request']);
  }
  if (command === 'status') {
    const seen = await look(target);
    return report(target, stateOf(seen), seen);
  }
  return stop(target);
}

main().catch((e) => {
  if (!(e instanceof Failure) && !e.code) throw e;
  console.error(`foreman: ${e.message}`);
  process.exitCode = 1;
});
