// Скрипт связи прораба с бригадирами — против поддельного сервера Omnigent.
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { SRC, project, write } from './helpers.mjs';

const SCRIPT = join(SRC, 'skills/foreman/scripts/omnigent.mjs');
const message = (role, text) => ({ type: 'message', role, content: [{ text }] });

let server, url, sessions, children, created, onMessage, polls;

beforeEach(async () => {
  sessions = {}; children = {}; created = null; polls = 0; onMessage = () => {};
  server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    const path = new URL(req.url, 'http://x').pathname.replace('/v1', '');
    const [, , id, sub] = path.split('/');
    const reply = (data, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (path === '/hosts') return reply({ hosts: [{ host_id: 'other', name: 'other', status: 'online' }, { host_id: 'h1', name: hostname(), status: 'online' }] });
    if (path === '/agents') return reply({ data: [{ id: 'a1', name: 'claude-native-ui' }, { id: 'a2', name: 'cursor-native-ui' }] });
    if (path === '/sessions' && req.method === 'GET') return reply({ data: [] });
    if (path === '/sessions') { created = body; add('new'); return reply({ id: 'new' }, 201); }
    const s = sessions[id];
    if (!s) return reply({ detail: 'session_not_found' }, 404);
    if (!sub) { polls++; return reply({ id, status: typeof s.status === 'function' ? s.status() : s.status, pending_elicitations: s.pending ?? [] }); }
    if (sub === 'child_sessions') return reply({ data: (children[id] ?? []).map((c) => ({ id: c, title: c, busy: sessions[c].status === 'running' })) });
    if (sub === 'items') return reply({ data: [...s.items].reverse() });
    s.events.push(body);
    if (body.type === 'message') { push(id, message('user', body.data.content[0].text)); onMessage(id, s.events.filter((e) => e.type === 'message').length); }
    return reply({ queued: true }, 202);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
});
afterEach(() => new Promise((r) => server.close(r)));

function add(id, status = 'idle', items = []) {
  sessions[id] = { status, items: [], events: [] };
  for (const it of items) push(id, it);
}
function push(id, item) {
  const { items } = sessions[id];
  items.push({ id: `${id}-${items.length}`, created_at: Date.now() / 1000, ...item });
}
function foreman(args, cwd = project(), env = {}) {
  return new Promise((done) => {
    const p = spawn(process.execPath, [SCRIPT, ...args], { cwd, env: { ...process.env, OMNIGENT_URL: url, FOREMAN_POLL_MS: '5', FOREMAN_REQUEST_GRACE_MS: '60', ...env } });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => done({ code, out, err }));
  });
}
const permission = (id, command) => ({
  elicitation_id: id,
  params: { message: 'Claude wants to call **Bash**', content_preview: `Bash(${JSON.stringify({ command, description: 'x' })})` },
});
const withBrief = (text) => { const p = project(); write(p, 'brief.md', text); return p; };

describe('start', () => {
  test('создаёт сессию на этой машине в корне проекта и отправляет бриф дословно', async () => {
    onMessage = (id) => push(id, message('assistant', 'ок'));
    const cwd = withBrief('Кнопка «Открыть».\n\nНужно: `код`, $HOME.\n');
    const r = await foreman(['start', 'brief.md'], cwd);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^ID: new$/m);
    assert.equal(created.host_id, 'h1');
    assert.equal(created.agent_id, 'a1');
    assert.match(created.workspace, new RegExp(`${cwd.split('/').pop()}$`));
    const sent = sessions.new.events[0].data.content[0].text;
    assert.match(sent, /^Прочитай `\.agents\/skills\/brigadier\/SKILL\.md`/);
    assert.ok(sent.endsWith('Кнопка «Открыть».\n\nНужно: `код`, $HOME.'));
  });

  test('сбой запуска харнеса повторяется', async () => {
    onMessage = (id, n) => push(id, n === 1 ? { type: 'error', code: 'harness_not_configured', message: 'нет claude' } : message('assistant', 'ок'));
    const r = await foreman(['start', 'brief.md'], withBrief('Задача'));
    assert.equal(r.code, 0, r.err);
    assert.equal(sessions.new.events.length, 2);
  });

  test('недоставленное из-за терминала сообщение отправляется ещё раз', async () => {
    add('b');
    const failure = { type: 'error', code: 'RuntimeError', message: 'Claude Code terminal did not become ready within 30.0s. The message was not delivered.' };
    onMessage = (id, n) => push(id, n === 1 ? failure : message('assistant', 'ок'));
    const r = await foreman(['send', 'b', 'да']);
    assert.equal(r.code, 0, r.err);
    assert.equal(sessions.b.events.length, 2);
  });

  test('другая ошибка запуска не повторяется', async () => {
    onMessage = (id) => push(id, { type: 'error', code: 'auth', message: 'нужен вход' });
    const r = await foreman(['start', 'brief.md'], withBrief('Задача'));
    assert.equal(r.code, 1);
    assert.match(r.err, /нужен вход/);
    assert.equal(sessions.new.events.length, 1);
  });

  test('ход не начался — ошибка без повторной отправки', async () => {
    const r = await foreman(['start', 'brief.md'], withBrief('Задача'));
    assert.equal(r.code, 1);
    assert.match(r.err, /ход не начался/);
    assert.equal(sessions.new.events.length, 1);
  });
});

describe('send', () => {
  test('занятому бригадиру сообщение не уходит', async () => {
    add('b', 'running');
    const r = await foreman(['send', 'b', 'да']);
    assert.equal(r.code, 1);
    assert.match(r.err, /выполняет ход/);
    assert.equal(sessions.b.events.length, 0);
  });

  test('текст уходит без добавок', async () => {
    add('b');
    onMessage = (id) => push(id, message('assistant', 'ок'));
    assert.equal((await foreman(['send', 'b', 'да'])).code, 0);
    assert.equal(sessions.b.events[0].data.content[0].text, 'да');
  });
});

describe('wait', () => {
  test('ждёт и бригадира, и роли, потом печатает последний ответ', async () => {
    add('b', 'idle', [message('assistant', 'в работе')]);
    add('planner', 'running');
    children.b = ['planner'];
    setTimeout(() => { sessions.planner.status = 'idle'; push('b', message('assistant', 'Предложение готово.')); }, 150);
    const r = await foreman(['wait', 'b']);
    assert.match(r.out, /^СОСТОЯНИЕ: ответ готов/);
    assert.match(r.out, /Предложение готово\./);
  });

  test('пауза между ходами роли и бригадира не принимается за конец', async () => {
    add('b', 'idle', [message('assistant', 'в работе')]);
    const trail = ['idle', 'idle', 'running', 'running'];
    sessions.b.status = () => {
      const s = trail[Math.floor(polls / 2)] ?? 'idle';
      if (s === 'running' && sessions.b.items.length === 1) push('b', message('assistant', 'План готов.'));
      return s;
    };
    assert.match((await foreman(['wait', 'b'])).out, /План готов\./);
  });

  test('вышло время — «ещё работает»', async () => {
    add('b', 'running');
    assert.match((await foreman(['wait', 'b', '--minutes', '0.001'])).out, /^СОСТОЯНИЕ: ещё работает/);
  });

  test('запрос разрешения, который висит дольше выдержки, прерывает ожидание и даёт ссылку на роль', async () => {
    add('b');
    add('implementer', 'running');
    // Запрос роли виден и у бригадира.
    sessions.b.pending = sessions.implementer.pending = [{ tool: 'Bash' }];
    children.b = ['implementer'];
    const r = await foreman(['wait', 'b']);
    assert.match(r.out, /^СОСТОЯНИЕ: ждёт человека/);
    assert.ok(r.out.includes(`Запрос к человеку: ${url}/c/implementer`));
  });

  test('команда из запроса печатается целиком', async () => {
    add('b');
    add('implementer', 'running');
    const command = `S=/tmp/x\n${'grep -n "с плана" docs/*.md\n'.repeat(40)}rm -f $S/*.done`;
    sessions.implementer.pending = [permission('e1', command)];
    children.b = ['implementer'];
    const r = await foreman(['wait', 'b']);
    assert.ok(r.out.includes('запрос разрешения: Bash: S=/tmp/x\ngrep'));
    assert.ok(r.out.includes('rm -f $S/*.done'));
  });

  test('запрос, закрывшийся сам, ожидание не прерывает и остаётся в отчёте', async () => {
    add('b', 'idle', [message('assistant', 'в работе')]);
    add('implementer', 'running');
    sessions.implementer.pending = [permission('e1', 'rm -f $S/*.done')];
    children.b = ['implementer'];
    setTimeout(() => { sessions.implementer.pending = []; }, 100);
    setTimeout(() => { sessions.implementer.status = 'idle'; push('b', message('assistant', 'Готово.')); }, 200);
    const r = await foreman(['wait', 'b'], project(), { FOREMAN_REQUEST_GRACE_MS: '5000' });
    assert.match(r.out, /^СОСТОЯНИЕ: ответ готов/);
    assert.match(r.out, /Запрос закрыт, пока шло ожидание:\nзапрос разрешения: Bash: rm -f \$S\/\*\.done/);
    assert.match(r.out, /Готово\./);
  });

  test('время вышло, а выдержка запроса ещё идёт — «ещё работает» с текстом запроса', async () => {
    add('b');
    add('implementer', 'running');
    sessions.implementer.pending = [permission('e1', 'ls')];
    children.b = ['implementer'];
    const r = await foreman(['wait', 'b', '--minutes', '0.001'], project(), { FOREMAN_REQUEST_GRACE_MS: '5000' });
    assert.match(r.out, /^СОСТОЯНИЕ: ещё работает/);
    assert.match(r.out, /Запрос к человеку: .*\nзапрос разрешения: Bash: ls/);
  });

  describe('--past-request', () => {
    test('на известном запросе не выходит и ждёт ответа бригадира', async () => {
      add('b', 'idle', [message('assistant', 'в работе')]);
      add('implementer', 'running');
      sessions.implementer.pending = [permission('e1', 'ls')];
      children.b = ['implementer'];
      setTimeout(() => { sessions.implementer.pending = []; }, 200);
      setTimeout(() => { sessions.implementer.status = 'idle'; push('b', message('assistant', 'Готово.')); }, 300);
      const r = await foreman(['wait', 'b', '--past-request']);
      assert.match(r.out, /^СОСТОЯНИЕ: ответ готов/);
      assert.match(r.out, /Готово\./);
    });

    test('новый запрос после известного — снова «ждёт человека»', async () => {
      add('b');
      add('implementer', 'running');
      sessions.implementer.pending = [permission('e1', 'ls')];
      children.b = ['implementer'];
      setTimeout(() => { sessions.implementer.pending = [permission('e2', 'pwd')]; }, 200);
      const r = await foreman(['wait', 'b', '--past-request']);
      assert.match(r.out, /^СОСТОЯНИЕ: ждёт человека/);
      assert.match(r.out, /запрос разрешения: Bash: pwd/);
    });

    test('известный запрос не закрыли за всё время — «ждёт человека»', async () => {
      add('b');
      add('implementer', 'running');
      sessions.implementer.pending = [permission('e1', 'ls')];
      children.b = ['implementer'];
      const r = await foreman(['wait', 'b', '--past-request', '--minutes', '0.005']);
      assert.match(r.out, /^СОСТОЯНИЕ: ждёт человека/);
    });
  });

  test('упавшая роль — «сбой» с текстом ошибки бригадира', async () => {
    add('b', 'idle', [message('assistant', 'в работе'), { type: 'error', code: 'network', message: 'EAI_AGAIN' }]);
    add('implementer', 'failed');
    children.b = ['implementer'];
    const r = await foreman(['wait', 'b']);
    assert.match(r.out, /^СОСТОЯНИЕ: сбой/);
    assert.match(r.out, /EAI_AGAIN/);
  });
});

test('stop останавливает роли и бригадира', async () => {
  add('b'); add('planner');
  children.b = ['planner'];
  assert.equal((await foreman(['stop', 'b'])).code, 0);
  assert.equal(sessions.planner.events[0].type, 'stop_session');
  assert.equal(sessions.b.events[0].type, 'stop_session');
});

test('неизвестная сессия и неизвестная команда — ошибка', async () => {
  assert.equal((await foreman(['status', 'нет'])).code, 1);
  assert.equal((await foreman(['fly', 'b'])).code, 1);
});
