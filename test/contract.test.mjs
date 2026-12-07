// Линтер контракта: статусы, номера замечаний и категории в промптах ролей
// и в скилле бригадира должны совпадать с src/contract.yaml.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ROLES, SRC, srcYaml, srcText } from './helpers.mjs';

const contract = srcYaml('contract.yaml').roles;
const brigadier = () => srcText('skills/brigadier/SKILL.md');

/** «<a | b>» или «a | b» → ['a', 'b']. */
const alternatives = (s) => s.trim().replace(/^<(.*)>$/, '$1').split('|').map((x) => x.trim());

function singleLine(text, label) {
  const lines = [...text.matchAll(new RegExp(`^\\s*${label}: (.+)$`, 'gm'))];
  assert.equal(lines.length, 1, `ровно одна строка «${label}:», найдено ${lines.length}`);
  return alternatives(lines[0][1]);
}

const sorted = (xs) => [...xs].sort();

describe('состав ролей', () => {
  test('контракт, значения по умолчанию и промпты описывают одни и те же роли', () => {
    assert.deepEqual(sorted(Object.keys(contract)), sorted(ROLES));
    assert.deepEqual(sorted(Object.keys(srcYaml('defaults.yaml').roles)), sorted(ROLES));
    const prompts = readdirSync(join(SRC, 'roles')).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3));
    assert.deepEqual(sorted(prompts), sorted(ROLES));
  });
});

describe('статусы ролей', () => {
  for (const role of ROLES) {
    test(`${role}: строка «Статус:» в шаблоне ответа совпадает с контрактом`, () => {
      assert.deepEqual(sorted(singleLine(srcText(`roles/${role}.md`), 'Статус')), sorted(contract[role].statuses));
    });

    test(`${role}: у бригадира есть маршрут на каждый статус`, () => {
      for (const status of contract[role].statuses) {
        assert.ok(brigadier().includes(`\`${role}\`: \`${status}\` →`), `нет маршрута \`${role}\`: \`${status}\` →`);
      }
    });
  }

  test('у бригадира нет маршрутов на роли и статусы вне контракта', () => {
    for (const [, role, status] of brigadier().matchAll(/`([a-z-]+)`: `([^`]+)` →/g)) {
      assert.ok(contract[role], `роль «${role}» не в контракте`);
      assert.ok(contract[role].statuses.includes(status), `статус «${status}» роли «${role}» не в контракте`);
    }
  });
});

describe('номера замечаний', () => {
  for (const role of ROLES) {
    const prefix = contract[role].findings;
    if (!prefix) continue;
    test(`${role}: нумерует замечания ${prefix}<n>, бригадир знает этот формат`, () => {
      assert.ok(srcText(`roles/${role}.md`).includes(`${prefix}<n>`));
      assert.ok(brigadier().includes(`${prefix}<n>`));
    });
  }

  test('префиксы замечаний у ролей не повторяются', () => {
    const prefixes = ROLES.map((r) => contract[r].findings).filter(Boolean);
    assert.equal(new Set(prefixes).size, prefixes.length);
  });
});

describe('категории блокера', () => {
  for (const role of ROLES) {
    const categories = contract[role].categories;
    if (!categories) continue;

    test(`${role}: строка «Категория:» совпадает с контрактом`, () => {
      assert.deepEqual(sorted(singleLine(srcText(`roles/${role}.md`), 'Категория')), sorted(categories));
    });

    test(`${role}: у бригадира есть маршрут на каждую категорию и нет лишних`, () => {
      for (const c of categories) assert.ok(brigadier().includes(`категория \`${c}\` →`), `нет маршрута для «${c}»`);
      for (const [, c] of brigadier().matchAll(/категория `([^`]+)` →/g)) assert.ok(categories.includes(c), `категория «${c}» не в контракте`);
    });
  }
});
