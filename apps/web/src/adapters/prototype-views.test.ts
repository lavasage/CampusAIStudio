import { expect, it } from 'vitest';
import { COPY, formatCopy, type CampusRun, type SessionUser } from '@campus-ai/shared';
import { c, type CampusData, type Space } from './campus-data.js';
import { initialUI, ledgerFilters, presentation, type Page } from './prototype-views.js';

const student: SessionUser = {
  tenantId: 'school',
  tenantName: 'School',
  userId: 'internal-a',
  displayName: 'Alex',
  account: 'S2401',
  role: 'STUDENT',
};
const teacher: SessionUser = { ...student, userId: 'teacher', role: 'TEACHER' };
const admin: SessionUser = { ...teacher, role: 'SCHOOL_ADMIN' };
const assignment = {
  id: 'lighting',
  title: 'Lighting',
  allowedModelIds: ['seedream-5.5'],
  billingUnit: 'PER_STEP' as const,
  isOpen: true,
  isClassroomMode: true,
};
const run: CampusRun = {
  id: 'delivered',
  studentId: student.userId,
  assignmentId: assignment.id,
  status: 'SUCCEEDED',
  billingUnit: 'PER_STEP',
  frozenPoints: 0,
  settledPoints: 13,
  prompt: 'Courtyard',
  enqueuedAt: '2026-12-01T00:00:00.000Z',
  nodes: [
    {
      id: 'n',
      status: 'SUCCEEDED',
      stepIndex: 0,
      modelId: 'seedream-5.5',
      assets: [{ id: 'original', contentType: 'image/png', byteLength: '100' }],
    },
  ],
};
import { DEFAULT_SPACE_POLICY } from './contracts.js';
const space: Space = {
  policy: DEFAULT_SPACE_POLICY,
  groups: [],
  groupsUnavailable: false,
  id: 'course',
  name: 'Course',
  semesterId: 'term',
  type: 'COURSE',
  status: 'ACTIVE',
  canManage: true,
  view: {
    id: 'course',
    name: 'Course',
    type: 'COURSE',
    members: [
      {
        userId: student.userId,
        displayName: student.displayName,
        studentNumber: student.account,
        status: 'ACTIVE',
      },
      { userId: 'internal-b', displayName: 'Sam', studentNumber: 'S2402', status: 'ACTIVE' },
      { userId: 'former', displayName: 'Former student', studentNumber: 'S2403', status: 'EXITED' },
    ],
  },
  assignments: [assignment, { ...assignment, id: 'editing', title: 'Editing' }],
  runs: [{ ...run, id: 'later-draft', status: 'RUNNING', nodes: [] }, run],
  submissions: [
    {
      id: 'work',
      studentId: student.userId,
      workflowRunId: run.id,
      assignmentId: assignment.id,
      submittedAt: run.enqueuedAt,
      review: { score: 0, comment: 'Revise', recommended: false, reviewerId: teacher.userId },
    },
  ],
  roster: [],
  supplements: [],
};
const budget = {
  id: 'term',
  termCode: 'Fall',
  totalPoolPoints: '8000000',
  regularAvailPoints: '0',
  reserveAvailPoints: '0',
  allocatedPoints: '8000000',
  exposurePoints: '0',
  isPausedByAdmin: false,
};
const data: CampusData = {
  health: undefined,
  items: [space],
  ledger: [],
  teachers: [],
  accounts: [],
  accountsUnavailable: false,
  terms: [],
  semesterId: 'term',
  budget,
};
const state = (page: Page) => ({ ...initialUI(), k: space.id, page });

it('joins the selected assignment to its entire roster and the exact submitted version', () => {
  const ui = state('detail');
  const progress = () =>
    presentation(teacher, ui, data).page().split('class="card class-progress"')[1]!;
  const rows = progress();
  for (const label of [
    c.classProgress,
    c.selectAssignment,
    'Alex',
    'S2401',
    'S2402',
    c.notStarted,
    formatCopy(c.graded, { score: 0 }),
  ])
    expect(rows).toContain(label);
  for (const [action, id] of [
    ['task', run.id],
    ['asset', 'original'],
    ['work', 'work'],
  ])
    expect(rows).toContain(`data-a="${action}" data-v="${id}"`);
  expect(rows).not.toMatch(/later-draft|Former student|internal-[ab]/);
  const awaitingGrade = {
    ...space,
    submissions: space.submissions.map((w) => ({ ...w, review: null })),
  };
  expect(presentation(teacher, ui, { ...data, items: [awaitingGrade] }).page()).toContain(
    c.submitted,
  );
  ui.monitor = 'editing';
  expect(progress().split(c.notStarted)).toHaveLength(3);
  expect(progress()).not.toContain('data-a="task"');
  expect(presentation(student, ui, data).page()).not.toContain(c.classProgress);
  const members = presentation(teacher, state('members'), data).page();
  expect(members).toContain('<span class="spacecode">S2401</span>');
  expect(members).toContain('data-a="editCap" data-v="internal-a"');
});

it('keeps archived review and delivery links visible and closes the creative controls', () => {
  const closed: CampusData = {
    ...data,
    items: [
      {
        ...space,
        status: 'ARCHIVED',
        canManage: false,
        assignments: [{ ...assignment, isOpen: false }],
        runs: [run],
      },
    ],
  };
  expect(presentation(student, state('reviews'), closed).page()).toContain(
    'data-a="work" data-v="work"',
  );
  const task = presentation(student, { ...state('task'), task: run.id }, closed).page();
  expect(task).toContain('data-a="asset" data-v="original"');
  expect(task).not.toMatch(/data-a="(useAgain|retryRun|generate)"/);
  expect(presentation(student, state('studio'), closed).page()).toContain(c.archivedReadOnly);
});

it.each([
  ['0', 'ok'],
  ['5599999', 'ok'],
  ['5600000', 'yellow'],
  ['7199999', 'yellow'],
  ['7200000', 'orange'],
  ['7839999', 'orange'],
  ['7840000', 'hard'],
  ['8000000', 'hard'],
] as const)('renders the current water level at %s points as %s', (exposurePoints, level) => {
  const page = presentation(admin, state('wallet'), {
    ...data,
    budget: { ...budget, exposurePoints },
  }).page();
  expect(page).toContain('class="meter-panel ' + level + '"');
  expect(page).toContain('<span>' + c.waterStatus[level] + '</span>');
});

it('keeps event codes for filtering and export while displaying and searching business names', () => {
  const eventTypes = [...Object.keys(c.ledgerEvents), 'FUTURE_EVENT'];
  const ledger = eventTypes.map((eventType, index) => ({
    id: String(index + 1),
    createdAt: run.enqueuedAt,
    spaceId: space.id,
    spaceName: space.name,
    semesterId: 'term',
    actorId: 'SYSTEM',
    eventType,
    deltaPoints: 13,
    signedPoints: 13,
    consumedPoints: 0,
    taskId: null,
    studentNumber: null,
    targetStudent: null,
    reason: eventType === 'FROZEN' || eventType === 'REGULAR_ALLOCATION' ? 'Workflow accepted' : '',
    approver: null,
    traceId: null,
    reversalOfEntryId: null,
    operationKey: null,
  }));
  const ui = state('ledger');
  const html = () => presentation(admin, ui, { ...data, ledger }).page();
  const visible = html().replace(/<[^>]+>/g, ' ');
  for (const code of eventTypes) {
    expect(visible).not.toContain(code);
    expect(html()).toContain('value="' + code + '"');
  }
  for (const label of [...Object.values(COPY.campus.ledgerEvents), c.otherLedgerEvent])
    expect(visible).toContain(label);
  expect(visible).not.toContain('SYSTEM');
  ui.filterEvent = 'FROZEN';
  ui.query = c.ledgerEvents.FROZEN;
  expect(ledgerFilters(ui)).toMatchObject({ eventType: 'FROZEN', q: c.ledgerEvents.FROZEN });
  const results = html().split('id="ledgerResults"')[1]!;
  expect(results).toContain(c.ledgerEvents.FROZEN);
  expect(results).toContain(c.ledgerReasons.FROZEN['Workflow accepted']);
  expect(results).not.toContain('Workflow accepted');
  expect(results).not.toContain(c.ledgerEvents.SETTLED);
  ui.filterEvent = 'REGULAR_ALLOCATION';
  ui.query = '';
  expect(html().split('id="ledgerResults"')[1]).toContain('Workflow accepted');
});
