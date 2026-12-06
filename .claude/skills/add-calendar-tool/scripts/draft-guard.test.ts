/**
 * The draft guard shared by the gateway setup scripts of add-calendar-tool, add-github-status and
 * add-seat-sites: draft and published differ only when a rule the script does not own would change
 * what the gateway does. Each skill keeps its own copy of draft-guard.mjs; this file tests this one
 * and keeps the other two byte-equal to it.
 */
import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { foreignRulesDiffer } from './draft-guard.mjs';

interface Rule {
  id: string;
  logicalId: string;
  name: string;
  source?: string;
  action: string;
  enabled: boolean;
  requireApproval: boolean;
  rateLimit: number | null;
  rateLimitWindow: string | null;
  priority?: number;
  identities: { type: string; id: string }[];
  targets: Record<string, string>[];
}

const owns = (r: Rule) => r.name.startsWith('Mine: ');

const custom = (name: string, priority: number, more: Partial<Rule> = {}): Rule => ({
  id: `id-${name}`,
  logicalId: `logical-${name}`,
  name,
  source: 'custom',
  action: 'block',
  enabled: true,
  requireApproval: false,
  rateLimit: null,
  rateLimitWindow: null,
  priority,
  identities: [{ type: 'agent', id: `gw-${priority}` }],
  targets: [{ kind: 'network', hostPattern: '*' }],
  ...more,
});

// The gateway's own rules as 1.42 returns them: one allow per secret or connection, all with one name.
const equipment: Rule[] = Array.from({ length: 14 }, (_, i) => ({
  id: `id-equipment-${i}`,
  logicalId: `logical-equipment-${i}`,
  name: 'Equipment access',
  source: 'equipment',
  action: 'allow',
  enabled: true,
  requireApproval: false,
  rateLimit: null,
  rateLimitWindow: null,
  priority: 10 + i,
  identities: [{ type: 'agent', id: `gw-${i % 4}` }],
  targets: [i % 3 ? { kind: 'connection', appConnectionId: `conn-${i}` } : { kind: 'secret', secretId: `sec-${i}` }],
}));

const published: Rule[] = [
  custom('Mine: allow', 0, { action: 'allow' }),
  custom('Scout: block private hosts', 1, {
    targets: ['10.*', '192.168.*', '172.22.*'].map((hostPattern) => ({ kind: 'network', hostPattern })),
  }),
  custom('Shared: block uploads', 2, {
    identities: [
      { type: 'agent', id: 'gw-a' },
      { type: 'agent', id: 'gw-b' },
    ],
  }),
  custom('PM: block everything else', 3),
  ...equipment,
];

const differs = (draft: Rule[]) => foreignRulesDiffer(draft, published, owns);
const edit = (name: string, change: (r: Rule) => Rule) => published.map((r) => (r.name === name ? change(r) : r));
const withEquipment = (eq: Rule[]) => [...published.filter((r) => r.source !== 'equipment'), ...eq];
// Shared moved to Scout's priority, and returned first, as the API may return a tie.
const [mine, scout, shared, ...rest] = published;
const sharedTiedWithScout = [mine, { ...shared, priority: scout.priority }, scout, ...rest];
// 5 and 14 share no factor, so this visits every index once: the same rules in another order.
const permuted = (i: number) => (i * 5) % equipment.length;

describe('foreignRulesDiffer', () => {
  it.each<[string, Rule[]]>([
    [
      // OneCLI returned a freshly published rule's targets in another order, and seat-sites' post-publish check refused.
      "regression: a rule's targets in another order",
      edit('Scout: block private hosts', (r) => ({ ...r, targets: [...r.targets].reverse() })),
    ],
    [
      "a rule's identities in another order",
      edit('Shared: block uploads', (r) => ({ ...r, identities: [...r.identities].reverse() })),
    ],
    [
      // OneCLI 1.42 (2026-12-03): the 14 equipment rules came back in another order, and the draft guard refused.
      'regression: the equipment rules at one shared priority, in another order',
      withEquipment(equipment.map((_, i) => ({ ...equipment[permuted(i)], priority: 10 }))),
    ],
    [
      'the equipment rules at permuted priorities',
      withEquipment(equipment.map((r, i) => ({ ...r, priority: 10 + permuted(i) }))),
    ],
    [
      // What a publish does: every rule gets a new id, the equipment rules a new logicalId, and
      // priorities are renumbered with their relative order kept.
      'new ids and renumbered priorities, relative order kept',
      published.map((r) => ({
        ...r,
        id: `new-${r.id}`,
        logicalId: `new-${r.logicalId}`,
        priority: r.priority! * 2 + 100,
      })),
    ],
    ['a change to a rule the script owns', edit('Mine: allow', (r) => ({ ...r, action: 'block' }))],
  ])('no difference: %s', (_, draft) => {
    expect(differs(draft)).toBe(false);
  });

  it('no difference: two custom rules at one priority, returned in another order on each side', () => {
    const [mine, tied, scout, ...rest] = sharedTiedWithScout;
    expect(foreignRulesDiffer(sharedTiedWithScout, [mine, scout, tied, ...rest], owns)).toBe(false);
  });

  it.each<[string, Rule[]]>([
    ...(
      [
        ['name', 'PM: block all'],
        ['action', 'allow'],
        ['enabled', false],
        ['requireApproval', true],
        ['rateLimit', 5],
        ['rateLimitWindow', 'day'],
        ['identities', [{ type: 'agent', id: 'gw-other' }]],
        ['targets', [{ kind: 'network', hostPattern: 'example.com' }]],
      ] as const
    ).map(([field, value]): [string, Rule[]] => [
      `a custom rule's ${field} changed`,
      edit('PM: block everything else', (r) => ({ ...r, [field]: value })),
    ]),
    [
      'two custom rules at different priorities swapped',
      edit('Scout: block private hosts', (r) => ({ ...r, priority: 4 })),
    ],
    ['two custom rules at different priorities, tied in the draft', sharedTiedWithScout],
    [
      'an equipment rule added',
      [...published, { ...equipment[0], targets: [{ kind: 'secret', secretId: 'sec-new' }] }],
    ],
    ['an equipment rule dropped', published.slice(0, -1)],
    ['an equipment rule changed', withEquipment([{ ...equipment[0], enabled: false }, ...equipment.slice(1)])],
  ])('a difference: %s', (_, draft) => {
    expect(differs(draft)).toBe(true);
  });

  it('a difference: a custom rule with no priority, even when both sides hold it the same', () => {
    const noPriority = edit('PM: block everything else', (r) => ({ ...r, priority: undefined }));
    expect(foreignRulesDiffer(noPriority, noPriority, owns)).toBe(true);
  });

  it('a rule named "Equipment access" with no equipment source keeps its place in the order', () => {
    const lookalike = (priority: number) => ({ ...equipment[0], source: undefined, priority });
    const before = [...published, lookalike(4)];
    const after = [
      ...published.map((r) => (r.name === 'PM: block everything else' ? { ...r, priority: 5 } : r)),
      lookalike(4),
    ];
    expect(foreignRulesDiffer(after, before, owns)).toBe(true);
  });
});

describe('draft-guard.mjs copies', () => {
  const copy = (skill: string) =>
    fs.readFileSync(path.join('.claude', 'skills', skill, 'scripts', 'draft-guard.mjs'), 'utf-8');

  // A skill removed by its REMOVE.md takes its folder with it; one still present must hold the copy.
  const present = ['add-github-status', 'add-seat-sites'].filter((s) =>
    fs.existsSync(path.join('.claude', 'skills', s)),
  );

  it.each(present)('%s/scripts/draft-guard.mjs matches add-calendar-tool', (skill) => {
    expect(copy(skill)).toBe(copy('add-calendar-tool'));
  });
});
