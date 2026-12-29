import { describe, expect, expectTypeOf, it } from 'vitest';
import { COPY, copyLabel, formatCopy, ROLE_LABELS, RoleSchema, RunStatusSchema } from '../index.js';
import zhCN from './zh-CN.json' with { type: 'json' };

function checkCopy(value: unknown, path: string) {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const entries = Object.entries(value);
    expect(entries.length, path).toBeGreaterThan(0);
    expect(Object.isFrozen(value), path).toBe(true);
    for (const [key, child] of entries) checkCopy(child, `${path}.${key}`);
    return;
  }
  expect(value, path).toBeTypeOf('string');
  expect(value, path).toMatch(/\S/);
}

describe('Chinese copy index', () => {
  it('exposes every JSON section as readonly and every leaf as nonblank text', () => {
    expect(COPY).toEqual(zhCN);
    checkCopy(COPY, 'COPY');
    expectTypeOf(COPY.login.fields.password).toEqualTypeOf<
      Readonly<typeof zhCN.login.fields.password>
    >();
  });

  it('keeps forbidden brands out of keys and values', () => {
    const text = JSON.stringify(zhCN).toLowerCase();
    for (const brand of [
      ['logo', 'icon'],
      ['光辉', '城市'],
    ]) {
      expect(text).not.toContain(brand.join(''));
    }
  });

  it('shares one label for each supported role', () => {
    expect(ROLE_LABELS).toBe(COPY.roles);
    expect(Object.keys(COPY.roles).sort()).toEqual([...RoleSchema.options].sort());
  });

  it('names every run, node, settlement, delivery and ledger code used in the portals', () => {
    const groups: [Readonly<Record<string, string>>, readonly string[]][] = [
      [COPY.campus.runStatus, RunStatusSchema.options],
      [COPY.ops.nodeStatus, ['RETRY_WAIT', 'DELIVERED_PENDING_FINAL']],
      [COPY.ops.settlementStatus, ['NORMAL', 'FEE_RECONCILIATION_REQUIRED']],
      [
        COPY.ops.deliveryEvents,
        [
          'WORKFLOW_QUEUED',
          'QUEUED',
          'NODE_READY',
          'PROVIDER_CALLBACK_RECEIVED',
          'PENDING',
          'PUBLISHED',
          'DEAD_LETTER',
        ],
      ],
      [
        COPY.campus.ledgerEvents,
        [
          'FROZEN',
          'FREEZE',
          'SETTLED',
          'RELEASED',
          'ADDITIONAL_HOLD',
          'FEE_REVIEW',
          'FEE_APPROVED',
          'REGULAR_ALLOCATION',
          'RESERVE_ALLOCATION',
          'RESERVE_SUPPLEMENT',
          'ADMIN_INTERVENTION',
          'ROSTER_ADDED',
          'PROJECT_LIMIT',
          'COURSE_GRANT',
          'COURSE_RECLAIM',
          'ADMIN_FROZEN',
          'ADMIN_UNFROZEN',
          'MEMBER_EXIT',
          'SPACE_ARCHIVED',
          'SPACE_HANDOVER',
          'ORDERS_PAUSED',
          'ORDERS_RESUMED',
          'REVERSED',
        ],
      ],
    ];
    for (const [labels, codes] of groups) {
      for (const code of codes) {
        expect(labels[code], code).toMatch(/\p{Script=Han}/u);
        expect(labels[code]).not.toMatch(/[A-Z_]{2,}/);
      }
      for (const unknown of ['FUTURE_CODE', '__proto__', 'constructor'])
        expect(copyLabel(labels, unknown, COPY.ops.unknownState)).toBe(COPY.ops.unknownState);
    }
  });

  it('provides a distinct login introduction and named actions for every role', () => {
    expect(Object.keys(COPY.login.profiles).sort()).toEqual([...RoleSchema.options].sort());
    const intros = RoleSchema.options.map((role) => COPY.login.profiles[role].intro);
    expect(new Set(intros).size).toBe(RoleSchema.options.length);
    for (const role of RoleSchema.options) {
      const name = COPY.roles[role];
      for (const template of [COPY.login.title, COPY.login.demo.fill]) {
        expect(formatCopy(template, { role: name })).toContain(name);
      }
      if (role !== 'PLATFORM_OPS') expect(COPY.login.profiles[role].hint).toMatch(/\S/);
    }
  });
});

describe('formatCopy', () => {
  it('substitutes all named placeholders, including repeats and zero, in one pass', () => {
    expect(formatCopy('{name} / {count} / {name}', { name: '$&{count}', count: 0 })).toBe(
      '$&{count} / 0 / $&{count}',
    );
  });

  it('preserves missing placeholders and only uses supplied variables', () => {
    expect(formatCopy('{empty}{missing} {constructor}', { empty: '' })).toBe(
      '{missing} {constructor}',
    );
  });
});
