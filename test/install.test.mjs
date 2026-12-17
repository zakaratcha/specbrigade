// Тесты установщика. Устройство установки — docs/layout.md.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  APPS, ROLES, SKILLS, SRC, LOCAL_FILE,
  project, run, install, read, exists, write, readYaml, srcYaml, srcText,
  isSymlink, linkTarget, reported, roleConfig, localConfig,
} from './helpers.mjs';

const HARNESS = { claude: 'claude-native', codex: 'codex-native', cursor: 'cursor-native' };

/** Ожидаемое содержимое executor по настройке роли (layout.md, «Настройки ролей»). */
function expectedExecutor(s) {
  const config = { harness: HARNESS[s.harness] };
  if (s.permissions === 'no-prompts') {
    if (s.harness === 'claude') config.permission_mode = 'bypassPermissions';
    if (s.harness === 'codex') config.permission_mode = 'full-access';
    if (s.harness === 'cursor') config.yolo = true;
  } else {
    if (s.harness === 'claude') config.permission_mode = 'auto';
    if (s.harness === 'codex') config.permission_mode = 'approve-for-me';
  }
  const executor = { type: 'omnigent', model: s.model, config };
  if (s.reasoning) executor.reasoning_effort = s.reasoning;
  return executor;
}

describe('раскладка в .agents', () => {
  test('ставит роли, конфиги ролей и скиллы', () => {
    const p = project();
    install(p);
    for (const role of ROLES) {
      assert.equal(read(p, `.agents/specbrigade/roles/${role}.md`), srcText(`roles/${role}.md`));
      assert.ok(exists(p, roleConfig(role)), roleConfig(role));
    }
    for (const skill of SKILLS) {
      assert.equal(read(p, `.agents/skills/${skill}/SKILL.md`), srcText(`skills/${skill}/SKILL.md`));
    }
  });

  test('скиллы вызывает только пользователь', () => {
    const p = project();
    install(p);
    for (const skill of SKILLS) {
      const front = read(p, `.agents/skills/${skill}/SKILL.md`).split('\n---\n')[0];
      assert.match(front, /^disable-model-invocation: true$/m, skill);
      assert.match(read(p, `.agents/skills/${skill}/agents/openai.yaml`), /allow_implicit_invocation: false/, skill);
    }
  });

  test('конфиг роли велит прочитать свой промпт', () => {
    const p = project();
    install(p);
    for (const role of ROLES) {
      const cfg = readYaml(p, roleConfig(role));
      assert.equal(cfg.spec_version, 1);
      assert.match(cfg.prompt, new RegExp(`\\.agents/specbrigade/roles/${role}\\.md`));
    }
  });
});

describe('симлинки скиллов в приложения', () => {
  test('по умолчанию — во все четыре приложения, относительными ссылками', () => {
    const p = project();
    install(p);
    for (const app of APPS) {
      for (const skill of SKILLS) {
        const rel = `.${app}/skills/${skill}`;
        assert.ok(isSymlink(p, rel), rel);
        assert.equal(linkTarget(p, rel), `../../.agents/skills/${skill}`);
        assert.ok(exists(p, `${rel}/SKILL.md`));
      }
    }
  });

  test('--apps сужает список', () => {
    const p = project();
    install(p, '--apps', 'claude,cursor');
    assert.ok(isSymlink(p, '.claude/skills/brigadier'));
    assert.ok(isSymlink(p, '.cursor/skills/brigadier'));
    assert.ok(!exists(p, '.codex'));
    assert.ok(!exists(p, '.opencode'));
  });

  test('--no-link не создаёт симлинков', () => {
    const p = project();
    install(p, '--no-link');
    for (const app of APPS) assert.ok(!exists(p, `.${app}`), app);
    assert.ok(exists(p, '.agents/skills/brigadier/SKILL.md'));
  });

  test('неизвестное приложение — ошибка, ничего не записано', () => {
    const p = project();
    const r = run(p, 'install', '--apps', 'claude,vscode');
    assert.notEqual(r.code, 0);
    assert.match(r.err, /vscode/);
    assert.ok(!exists(p, '.agents'));
  });
});

describe('только свои скиллы', () => {
  test('чужой скилл в .agents/skills не линкуется, чужой симлинк не трогается', () => {
    const p = project();
    write(p, '.agents/skills/other/SKILL.md', 'other');
    write(p, '.claude/skills/mine/SKILL.md', 'mine');
    install(p);
    assert.ok(!exists(p, '.claude/skills/other'));
    assert.equal(read(p, '.claude/skills/mine/SKILL.md'), 'mine');
    assert.equal(read(p, '.agents/skills/other/SKILL.md'), 'other');
  });
});

describe('чужие файлы не удаляются, свои восстанавливаются', () => {
  test('повторная установка', () => {
    const p = project();
    install(p);
    write(p, '.agents/specbrigade/roles/notes.md', 'notes');
    write(p, '.agents/skills/brigadier/extra.md', 'extra');
    write(p, '.agents/specbrigade/roles/planner.md', 'испорчено');
    install(p);
    assert.equal(read(p, '.agents/specbrigade/roles/notes.md'), 'notes');
    assert.equal(read(p, '.agents/skills/brigadier/extra.md'), 'extra');
    assert.equal(read(p, '.agents/specbrigade/roles/planner.md'), srcText('roles/planner.md'));
  });

  test('свой файл, подменённый симлинком, заменяется файлом, цель симлинка не трогается', () => {
    const p = project();
    install(p);
    write(p, 'my-planner.md', 'моё');
    symlinkSync('../../../my-planner.md', join(p, '.agents/specbrigade/roles/planner.md.tmp'));
    renameSync(join(p, '.agents/specbrigade/roles/planner.md.tmp'), join(p, '.agents/specbrigade/roles/planner.md'));
    assert.ok(isSymlink(p, '.agents/specbrigade/roles/planner.md'));
    install(p);
    assert.equal(read(p, 'my-planner.md'), 'моё');
    assert.ok(!isSymlink(p, '.agents/specbrigade/roles/planner.md'));
    assert.equal(read(p, '.agents/specbrigade/roles/planner.md'), srcText('roles/planner.md'));
  });

  test('чужое в omnigent.local не удаляется и не попадает в отчёт', () => {
    const p = project();
    write(p, '.agents/specbrigade/omnigent.local/custom/config.yaml', 'custom');
    write(p, '.agents/specbrigade/omnigent.local/planner/notes.md', 'notes');
    const r = install(p);
    assert.equal(read(p, '.agents/specbrigade/omnigent.local/custom/config.yaml'), 'custom');
    assert.equal(read(p, '.agents/specbrigade/omnigent.local/planner/notes.md'), 'notes');
    assert.doesNotMatch(r.out, /удалено/);
  });
});

describe('определений агентов приложений нет', () => {
  test('ничего не пишется в .<приложение>/agents и .agents/agents', () => {
    const p = project();
    install(p);
    assert.ok(!exists(p, '.agents/agents'));
    for (const app of APPS) assert.ok(!exists(p, `.${app}/agents`), app);
  });
});

describe('схема OpenSpec', () => {
  const OWN_IDS = () => srcYaml('schema/schema.yaml').artifacts.map((a) => a.id);

  test('по умолчанию копирует свою схему целиком', () => {
    const p = project();
    install(p);
    assert.equal(read(p, 'openspec/schemas/specbrigade/schema.yaml'), srcText('schema/schema.yaml'));
    for (const t of readdirSync(join(SRC, 'schema/templates'))) {
      assert.equal(read(p, `openspec/schemas/specbrigade/templates/${t}`), srcText(`schema/templates/${t}`));
    }
  });

  test('--schema: заменяет свои артефакты и apply, чужие артефакты сохраняет', () => {
    const p = project();
    write(p, 'openspec/schemas/custom/schema.yaml', [
      'name: custom',
      'version: 1',
      'artifacts:',
      '  - id: proposal',
      '    generates: proposal.md',
      '    instruction: старая инструкция',
      '    requires: []',
      '  - id: extra',
      '    generates: extra.md',
      '    description: Пользовательский артефакт',
      '    template: extra.md',
      '    instruction: пользовательский артефакт',
      '    requires: [proposal]',
      'apply:',
      '  requires: [proposal]',
      '  tracks: proposal.md',
      '',
    ].join('\n'));
    write(p, 'openspec/schemas/custom/templates/extra.md', 'шаблон\n');
    install(p, '--schema', 'custom');
    const own = srcYaml('schema/schema.yaml');
    const got = readYaml(p, 'openspec/schemas/custom/schema.yaml');
    assert.equal(got.name, 'custom');
    for (const id of OWN_IDS()) {
      assert.deepEqual(got.artifacts.find((a) => a.id === id), own.artifacts.find((a) => a.id === id), id);
    }
    assert.equal(got.artifacts.find((a) => a.id === 'extra')?.instruction, 'пользовательский артефакт');
    assert.deepEqual(got.apply, own.apply);
    assert.ok(exists(p, 'openspec/schemas/custom/templates/proposal.md'));
    assert.ok(!exists(p, 'openspec/schemas/specbrigade'));
  });

  test('--schema с несуществующей схемой — ошибка', () => {
    const p = project();
    const r = run(p, 'install', '--schema', 'missing');
    assert.notEqual(r.code, 0);
    assert.match(r.err, /missing/);
    assert.ok(!exists(p, '.agents'));
  });

  test('--schema с некорректной схемой — ошибка', () => {
    const p = project();
    write(p, 'openspec/schemas/broken/schema.yaml', 'artifacts: [oops\n');
    const r = run(p, 'install', '--schema', 'broken');
    assert.notEqual(r.code, 0);
    assert.match(r.err, /broken/);
    assert.ok(!exists(p, '.agents'));
  });

  const invalid = {
    'артефакт без generates, description и template': ['artifacts:\n  - id: extra\n', /extra: нет generates/],
    'ссылка на несуществующий артефакт': ['artifacts:\n  - {id: extra, generates: x.md, description: x, template: x.md, requires: [ghost]}\n', /ghost/],
    'instruction артефакта не строка': ['artifacts:\n  - {id: extra, generates: x.md, description: x, template: x.md, instruction: 123}\n', /extra: instruction — строка/],
    'description схемы не строка': ['description: 123\nartifacts:\n  - {id: extra, generates: x.md, description: x, template: x.md}\n', /description — строка/],
    'путь шаблона вне каталога': ['artifacts:\n  - {id: extra, generates: x.md, description: x, template: ../x.md}\n', /extra: template — относительный путь/],
    'нет файла шаблона': ['artifacts:\n  - {id: extra, generates: x.md, description: x, template: x.md}\n', /extra: нет шаблона templates\/x\.md/],
    'version больше Number.MAX_SAFE_INTEGER': ['artifacts:\n  - {id: extra, generates: x.md, description: x, template: x.md}\n', /version/, 'version: 9007199254740992\n'],
    'цикл в requires': ['artifacts:\n  - {id: a, generates: a.md, description: a, template: a.md, requires: [b]}\n  - {id: b, generates: b.md, description: b, template: b.md, requires: [a]}\n', /цикл/],
  };
  for (const [name, [artifacts, message, version = 'version: 1\n']] of Object.entries(invalid)) {
    test(`--schema: ${name} — ошибка, ничего не записано`, () => {
      const p = project();
      const text = `name: custom\n${version}${artifacts}`;
      write(p, 'openspec/schemas/custom/schema.yaml', text);
      const r = run(p, 'install', '--schema', 'custom');
      assert.notEqual(r.code, 0);
      assert.match(r.err, message);
      assert.equal(read(p, 'openspec/schemas/custom/schema.yaml'), text);
      assert.ok(!exists(p, '.agents'));
    });
  }

  for (const template of ['design.md', './design.md']) {
    test(`--schema: шаблон чужого артефакта может быть из пакета (${template})`, () => {
      const p = project();
      write(p, 'openspec/schemas/custom/schema.yaml', `name: custom\nversion: 1\nartifacts:\n  - {id: extra, generates: x.md, description: x, template: ${template}}\n`);
      install(p, '--schema', 'custom');
      assert.equal(readYaml(p, 'openspec/schemas/custom/schema.yaml').artifacts.find((a) => a.id === 'extra').template, template);
      assert.ok(exists(p, 'openspec/schemas/custom/templates/design.md'));
    });
  }

  test('--schema: шаблон-симлинк за пределы templates/ — ошибка, ничего не записано', () => {
    const p = project();
    const text = 'name: custom\nversion: 1\nartifacts:\n  - {id: extra, generates: x.md, description: x, template: x.md}\n';
    write(p, 'openspec/schemas/custom/schema.yaml', text);
    write(p, 'outside.md', 'чужое\n');
    mkdirSync(join(p, 'openspec/schemas/custom/templates'));
    symlinkSync('../../../../outside.md', join(p, 'openspec/schemas/custom/templates/x.md'));
    const r = run(p, 'install', '--schema', 'custom');
    assert.notEqual(r.code, 0);
    assert.match(r.err, /extra: шаблон templates\/x\.md ведёт за пределы templates\//);
    assert.equal(read(p, 'openspec/schemas/custom/schema.yaml'), text);
    assert.ok(!exists(p, '.agents'));
  });

  test('--schema с артефактом без id — ошибка', () => {
    const p = project();
    write(p, 'openspec/schemas/broken/schema.yaml', 'name: broken\nartifacts: [null]\n');
    const r = run(p, 'install', '--schema', 'broken');
    assert.notEqual(r.code, 0);
    assert.match(r.err, /id/);
    assert.equal(read(p, 'openspec/schemas/broken/schema.yaml'), 'name: broken\nartifacts: [null]\n');
    assert.ok(!exists(p, '.agents'));
  });
});

describe('openspec/config.yaml не перезаписывается', () => {
  test('создаётся, если его нет', () => {
    const p = project();
    install(p);
    assert.equal(read(p, 'openspec/config.yaml'), srcText('openspec-config.yaml'));
  });

  test('существующий не трогается', () => {
    const p = project();
    write(p, 'openspec/config.yaml', 'schema: specbrigade\ncontext: мой\n');
    install(p);
    assert.equal(read(p, 'openspec/config.yaml'), 'schema: specbrigade\ncontext: мой\n');
  });

  test('с --schema не создаётся', () => {
    const p = project();
    write(p, 'openspec/schemas/custom/schema.yaml', 'name: custom\nversion: 1\nartifacts: []\n');
    install(p, '--schema', 'custom');
    assert.ok(!exists(p, 'openspec/config.yaml'));
  });
});

describe('отчёт об изменённых путях', () => {
  test('первая установка перечисляет созданное', () => {
    const p = project();
    const paths = reported(install(p).out);
    assert.ok(paths.includes('.agents/specbrigade/roles/planner.md'));
    assert.ok(paths.includes(roleConfig('reviewer')));
    assert.ok(paths.includes('.claude/skills/brigadier'));
  });

  test('повторная установка без изменений ничего не перечисляет', () => {
    const p = project();
    install(p);
    assert.deepEqual(reported(install(p).out), []);
  });

  test('восстановленный свой файл попадает в отчёт', () => {
    const p = project();
    install(p);
    write(p, '.agents/specbrigade/roles/implementer.md', 'испорчено');
    assert.deepEqual(reported(install(p).out), ['.agents/specbrigade/roles/implementer.md']);
  });
});

describe('локальные переопределения', () => {
  test('.gitignore получает свои строки один раз', () => {
    const p = project();
    write(p, '.gitignore', 'node_modules/\n');
    install(p);
    install(p);
    const lines = read(p, '.gitignore').split('\n');
    assert.ok(lines.includes('node_modules/'));
    assert.equal(lines.filter((l) => l === LOCAL_FILE).length, 1);
    assert.equal(lines.filter((l) => l === '.agents/specbrigade/omnigent.local/').length, 1);
    assert.equal(lines.filter((l) => l === '.agents/plans/').length, 1);
  });

  test('.gitignore создаётся, если его нет', () => {
    const p = project();
    install(p);
    assert.ok(read(p, '.gitignore').split('\n').includes(LOCAL_FILE));
  });

  test('локальный файл не меняется, конфиги по умолчанию не зависят от него', () => {
    const p = project();
    const local = 'roles:\n  implementer:\n    harness: claude\n    model: claude-sonnet-5-5\n    reasoning: high\n';
    write(p, LOCAL_FILE, local);
    install(p);
    install(p);
    assert.equal(read(p, LOCAL_FILE), local);
    const defaults = srcYaml('defaults.yaml').roles.implementer;
    assert.deepEqual(readYaml(p, roleConfig('implementer')).executor, expectedExecutor(defaults));
  });

  test('переопределённая роль получает локальный конфиг, остальные — нет', () => {
    const p = project();
    write(p, LOCAL_FILE, 'roles:\n  implementer:\n    harness: claude\n    model: claude-sonnet-5-5\n    reasoning: high\n');
    install(p);
    assert.deepEqual(readYaml(p, localConfig('implementer')).executor, expectedExecutor({
      harness: 'claude', model: 'claude-sonnet-5-5', reasoning: 'high', permissions: 'no-prompts',
    }));
    for (const role of ROLES.filter((r) => r !== 'implementer')) assert.ok(!exists(p, localConfig(role)), role);
  });

  test('незаданные поля берутся из значений по умолчанию', () => {
    const p = project();
    write(p, LOCAL_FILE, 'roles:\n  reviewer:\n    permissions: ask\n');
    install(p);
    const defaults = srcYaml('defaults.yaml').roles.reviewer;
    assert.deepEqual(readYaml(p, localConfig('reviewer')).executor, expectedExecutor({ ...defaults, permissions: 'ask' }));
  });

  test('убранное переопределение удаляет локальный конфиг', () => {
    const p = project();
    write(p, LOCAL_FILE, 'roles:\n  planner:\n    model: claude-sonnet-5-5\n');
    install(p);
    assert.ok(exists(p, localConfig('planner')));
    write(p, LOCAL_FILE, 'roles: {}\n');
    install(p);
    assert.ok(!exists(p, localConfig('planner')));
  });

  test('без локального файла локальных конфигов нет', () => {
    const p = project();
    install(p);
    assert.ok(!exists(p, '.agents/specbrigade/omnigent.local'));
  });
});

describe('проверка локального файла до записи', () => {
  const cases = {
    'неизвестная роль': ['roles:\n  boss:\n    model: x\n', /boss/],
    'неизвестный харнес': ['roles:\n  planner:\n    harness: gemini\n', /gemini/],
    'неизвестное поле': ['roles:\n  planner:\n    temperature: 1\n', /temperature/],
    'неизвестный режим прав': ['roles:\n  planner:\n    permissions: always\n', /always/],
    'рассуждения у cursor': ['roles:\n  implementer:\n    reasoning: high\n', /cursor/],
    'рассуждения у роли, переведённой на cursor': ['roles:\n  planner:\n    harness: cursor\n    model: grok-4.7\n    reasoning: high\n', /cursor/],
    'битый YAML': ['roles: [\n', /specbrigade\.local\.yaml/],
    'roles не объект': ['roles: false\n', /roles/],
    'настройки роли списком': ['roles:\n  planner: []\n', /planner/],
    'неизвестный уровень рассуждений': ['roles:\n  planner:\n    reasoning: wrong_value\n', /wrong_value/],
    'уровень рассуждений, которого нет у харнеса': ['roles:\n  planner:\n    reasoning: minimal\n', /minimal/],
  };
  for (const [name, [text, message]] of Object.entries(cases)) {
    test(name, () => {
      const p = project();
      write(p, LOCAL_FILE, text);
      const r = run(p, 'install');
      assert.notEqual(r.code, 0);
      assert.match(r.err, message);
      assert.ok(!exists(p, '.agents/specbrigade'), 'ничего не записано');
      assert.ok(!exists(p, 'openspec'), 'ничего не записано');
    });
  }

  test('при переводе роли на cursor унаследованный уровень рассуждений отбрасывается', () => {
    const p = project();
    write(p, LOCAL_FILE, 'roles:\n  planner:\n    harness: cursor\n    model: grok-4.7\n');
    install(p);
    assert.deepEqual(readYaml(p, localConfig('planner')).executor, expectedExecutor({
      harness: 'cursor', model: 'grok-4.7', permissions: 'no-prompts',
    }));
  });

  test('перевод режима прав в ключ харнеса', () => {
    for (const harness of ['claude', 'codex', 'cursor']) {
      for (const permissions of ['no-prompts', 'ask']) {
        const p = project();
        const model = { claude: 'claude-opus-5-5', codex: 'gpt-6.3-astra', cursor: 'grok-4.7' }[harness];
        write(p, LOCAL_FILE, `roles:\n  reviewer:\n    harness: ${harness}\n    model: ${model}\n    permissions: ${permissions}\n${harness === 'cursor' ? '' : '    reasoning: high\n'}`);
        install(p);
        assert.deepEqual(readYaml(p, localConfig('reviewer')).executor, expectedExecutor({
          harness, model, permissions, reasoning: harness === 'cursor' ? undefined : 'high',
        }), `${harness}/${permissions}`);
      }
    }
  });
});

describe('значения по умолчанию', () => {
  test('матрица ролей', () => {
    const d = srcYaml('defaults.yaml').roles;
    assert.deepEqual(Object.keys(d).sort(), [...ROLES].sort());
    assert.deepEqual(d.planner, { harness: 'claude', model: 'claude-opus-5-5', reasoning: 'high', permissions: 'no-prompts' });
    assert.deepEqual(d['spec-reviewer'], { harness: 'codex', model: 'gpt-6.3-astra', reasoning: 'high', permissions: 'no-prompts' });
    assert.deepEqual(d.implementer, { harness: 'cursor', model: 'grok-4.7[context=500k,reasoning_effort=xhigh,fast=false]', permissions: 'no-prompts' });
    assert.deepEqual(d.reviewer, { harness: 'codex', model: 'gpt-6.3-astra', reasoning: 'high', permissions: 'no-prompts' });
  });

  test('конфиги по умолчанию собраны из defaults.yaml', () => {
    const p = project();
    install(p);
    const d = srcYaml('defaults.yaml').roles;
    for (const role of ROLES) assert.deepEqual(readYaml(p, roleConfig(role)).executor, expectedExecutor(d[role]), role);
  });
});

describe('CLI: справка', () => {
  for (const args of [['--help'], ['-h'], ['install', '--help']]) {
    test(args.join(' '), () => {
      const p = project();
      const r = run(p, ...args);
      assert.equal(r.code, 0);
      assert.match(r.out, /specbrigade install/);
      assert.ok(!exists(p, '.agents'), 'ничего не записано');
    });
  }
});
