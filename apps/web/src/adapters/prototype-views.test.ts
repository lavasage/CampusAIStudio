import { expect, it, vi } from 'vitest';
import { COPY, formatCopy, type CampusRun, type SessionUser } from '@campus-ai/shared';
import { c, type CampusData, type Space } from './campus-data.js';
import { initialUI, ledgerFilters, menus, presentation, type Page } from './prototype-views.js';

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
import { actorDirectory } from './display-format.js';
import { DEFAULT_SPACE_POLICY } from './contracts.js';
const space: Space = {
  policy: DEFAULT_SPACE_POLICY,
  groups: [],
  groupsUnavailable: false,
  assistants: [],
  assistantsUnavailable: false,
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
  semesterPolicy: undefined,
  semesterPolicyUnavailable: true,
  items: [space],
  ledger: [],
  teachers: [],
  accounts: [],
  accountsUnavailable: false,
  terms: [],
  semesterId: 'term',
  budget,
};
const state = (page: Page) => ({ ...initialUI(), activeSpaceId: space.id, page });

it('allows a namesake successor but disables empty and archived handovers', () => {
  const owner = { id: 'current', displayName: 'Chen', account: 'T001' };
  const twin = { ...owner, id: 'successor', account: 'T002' };
  function render(teachers: CampusData['teachers'], status: Space['status'] = 'ACTIVE') {
    return presentation(admin, state('handover'), {
      ...data,
      teachers,
      items: [{ ...space, status, ownerName: owner.displayName, ownerUserId: owner.id }],
    }).page();
  }
  const disabled = /<button(?=[^>]*data-a="swap")[^>]*disabled/;
  expect(render([owner])).toMatch(disabled);
  const html = render([owner, twin]);
  expect(html).not.toContain('value="current"');
  expect(html).toContain('value="successor"');
  expect(html).toContain('Chen · T002');
  expect(html).not.toMatch(disabled);
  expect(render([owner, twin], 'ARCHIVED')).toMatch(disabled);
});

it('keeps order IDs in action values, not task titles or review captions', () => {
  const id = 'cmyawc9s1000nv5i0s0jso888';
  const item = {
    ...space,
    runs: [{ ...run, id }],
    submissions: space.submissions.map((work) => ({ ...work, workflowRunId: id })),
  };
  for (const page of ['tasks', 'reviews'] as const) {
    const html = presentation(student, state(page), { ...data, items: [item] }).page();
    expect(html).toContain(assignment.title);
    expect(html.replace(/<[^>]*>/g, '')).not.toContain(id);
    if (page === 'tasks') {
      expect(html).toContain(id);
      expect(html).toContain('#o888');
    }
  }
});

it('resolves permitted actor names and respects withheld identities', () => {
  const actor = actorDirectory(data);
  const id = 'cmyawc9n50001v5g838u5lbab';
  expect(actor(student.userId, '')).toBe('Alex · S2401');
  expect(actor(id, id)).toBe(c.systemActor);
  expect(actor(id, `Owner · ${id}`)).toBe('Owner');
  expect(actor('', '')).toBe(c.hiddenActor);
});

it('only promises a delivery while the task is actually in flight', () => {
  function detail(status: CampusRun['status']) {
    const emptyRun = { ...run, status, settledPoints: 0, nodes: [] };
    const item = { ...space, runs: [emptyRun], submissions: [] };
    return presentation(
      student,
      { ...state('task'), task: run.id },
      { ...data, items: [item] },
    ).page();
  }
  for (const status of ['FAILED', 'CANCELLED', 'SUCCEEDED', 'PARTIAL_SUCCEEDED'] as const) {
    const view = detail(status);
    expect(view).not.toContain(c.queued);
    expect(view).toContain(c.noRuns);
    expect(view).toContain(c.runStatus[status]);
    expect(view).toContain(space.name);
  }
  expect(detail('UNKNOWN_TIMEOUT')).not.toContain(c.queued);
  expect(detail('UNKNOWN_TIMEOUT')).toContain(c.runStatus.UNKNOWN_TIMEOUT);
  for (const status of ['QUEUED', 'RUNNING', 'TRANSFERRING'] as const)
    expect(detail(status)).toContain(c.queued);
});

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

function ledgerEntry(eventType: string, index: number) {
  return {
    id: String(index + 1),
    createdAt: run.enqueuedAt,
    spaceId: space.id,
    spaceName: space.name,
    semesterId: 'term',
    actorId: 'SYSTEM',
    actorAccount: null,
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
  };
}

it('filters by authorized ledger accounts without an account directory and preserves row order', () => {
  const viewer = {
    ...admin,
    userId: 'school-admin',
    account: 'ADM01',
    displayName: '\u8bd5\u70b9\u6821\u7ba1\u7406\u5458',
  };
  const actor = { actorId: viewer.userId, actorAccount: viewer.account };
  const ledger: CampusData['ledger'] = [
    { ...ledgerEntry('COURSE_GRANT', 2), ...actor },
    { ...ledgerEntry('REGULAR_ALLOCATION', 1), ...actor },
    { ...ledgerEntry('ROSTER_ADDED', 0), actorId: teacher.userId, actorAccount: 'T001' },
  ];
  const ui = state('ledger');
  const ids = (query: string, restricted = false) => {
    ui.query = query;
    const rows = restricted
      ? ledger.map((row) => ({ ...row, actorId: '', actorAccount: null }))
      : ledger;
    const html = presentation(restricted ? student : viewer, ui, { ...data, ledger: rows }).page();
    const results = html.split('id="ledgerResults"')[1]!;
    expect(results).toBeDefined();
    return Array.from(results.matchAll(/<strong>#(\d+)<\/strong>/g), (match) => match[1]);
  };
  ledger.unshift(ledgerEntry('SETTLED', 3));
  for (const q of [c.systemActor, 'SyStEm', c.systemActor.slice(0, 1), c.ledgerEvents.SETTLED])
    expect(ids(q)).toEqual(['4']);
  expect(ids(c.systemActor, true)).toEqual([]);
  expect(ids('T001')).toEqual(['1']);
  ledger.shift();
  const queries = ['ADM01', 'adm01', viewer.displayName, `${viewer.displayName} · ADM01`];
  const withoutDot = `${viewer.displayName} ADM01`;
  for (const q of queries) expect(ids(q)).toEqual(['3', '2']);
  expect(ids(withoutDot)).toEqual([]);
  expect(ids('T001')).toEqual(['1']);
  expect(ids('', true)).toEqual(['3', '2', '1']);
  for (const q of [...queries, withoutDot, 'T001', 'Chen']) expect(ids(q, true)).toEqual([]);
  ui.filterSpace = space.id;
  ui.filterActor = viewer.userId;
  ui.filterEvent = 'COURSE_GRANT';
  for (const q of queries) expect(ids(q)).toEqual(['3']);
  expect(ids(withoutDot)).toEqual([]);
  expect(ids('T001')).toEqual([]);
});

it('keeps event codes for filtering and export while displaying and searching business names', () => {
  const eventTypes = [...Object.keys(c.ledgerEvents), 'FUTURE_EVENT'];
  const ledger = eventTypes.map(ledgerEntry);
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

it('shows manual submission controls only for eligible unsubmitted runs on active open manual assignments', () => {
  const manualAsgn = {
    ...assignment,
    id: 'manual-1',
    title: 'Manual Work',
    manualSubmission: true,
  };
  const autoAsgn = { ...assignment, id: 'auto-1', title: 'Auto Work', manualSubmission: false };
  const manualRun: CampusRun = {
    ...run,
    id: 'run-m1',
    assignmentId: manualAsgn.id,
    status: 'SUCCEEDED',
  };
  const partialRun: CampusRun = {
    ...run,
    id: 'run-m2',
    assignmentId: manualAsgn.id,
    status: 'PARTIAL_SUCCEEDED',
  };
  const failedRun: CampusRun = {
    ...run,
    id: 'run-m3',
    assignmentId: manualAsgn.id,
    status: 'FAILED',
  };
  const autoRun: CampusRun = {
    ...run,
    id: 'run-a1',
    assignmentId: autoAsgn.id,
    status: 'SUCCEEDED',
  };
  const manualSpace: Space = {
    ...space,
    assignments: [manualAsgn, autoAsgn],
    runs: [manualRun, partialRun, failedRun, autoRun],
    submissions: [],
  };
  const manualData: CampusData = { ...data, items: [manualSpace] };

  const tasksHtml = presentation(student, state('tasks'), manualData).page();
  expect(tasksHtml).toContain(`data-a="submitWork" data-v="${space.id}|run-m1"`);
  expect(tasksHtml).toContain(`data-a="submitWork" data-v="${space.id}|run-m2"`);
  expect(tasksHtml).not.toContain(`data-a="submitWork" data-v="${space.id}|run-m3"`);
  expect(tasksHtml).not.toContain(`data-a="submitWork" data-v="${space.id}|run-a1"`);

  const studioManual = presentation(
    student,
    { ...state('studio'), asgn: manualAsgn.id },
    manualData,
  ).page();
  expect(studioManual).toContain(c.submitGenerateManual);
  expect(studioManual).toContain(c.manualSubmissionStudentHint);

  const studioAuto = presentation(
    student,
    { ...state('studio'), asgn: autoAsgn.id },
    manualData,
  ).page();
  expect(studioAuto).toContain(c.submitGenerateAuto);

  // Once submitted, closed, or archived, no submitWork control is rendered.
  const submittedData: CampusData = {
    ...manualData,
    items: [
      {
        ...manualSpace,
        submissions: [
          {
            id: 'sub-m1',
            studentId: student.userId,
            assignmentId: manualAsgn.id,
            workflowRunId: manualRun.id,
            submittedAt: run.enqueuedAt,
            review: null,
          },
        ],
      },
    ],
  };
  expect(presentation(student, state('tasks'), submittedData).page()).not.toContain(
    'data-a="submitWork"',
  );

  const closedManualData: CampusData = {
    ...manualData,
    items: [{ ...manualSpace, assignments: [{ ...manualAsgn, isOpen: false }] }],
  };
  expect(presentation(student, state('tasks'), closedManualData).page()).not.toContain(
    'data-a="submitWork"',
  );
});

it('exposes TA management and progress export only to the responsible teacher, and supplement rejection / policy editor to admin', () => {
  const taUser: SessionUser = { ...student, userId: 'ta-1', account: 'TA01', role: 'TA' };
  const richSpace: Space = {
    ...space,
    assistants: [{ id: 'ta-1', displayName: 'Assistant One', account: 'TA01' }],
    supplements: [
      {
        id: 'sup-pending',
        registeredBy: teacher.userId,
        responsibleTeacherId: teacher.userId,
        requestedPoints: 500,
        evidence: 'Pending request',
        status: 'PENDING',
        approvedBy: null,
      },
      {
        id: 'sup-rejected',
        registeredBy: teacher.userId,
        responsibleTeacherId: teacher.userId,
        requestedPoints: 300,
        evidence: 'Rejected request',
        status: 'REJECTED',
        approvedBy: null,
        rejectionReason: 'Insufficient evidence',
      },
    ],
  };
  const richData: CampusData = {
    ...data,
    semesterPolicy: { ...DEFAULT_SPACE_POLICY, version: 2 },
    semesterPolicyUnavailable: false,
    items: [richSpace],
  };

  const teacherDetail = presentation(teacher, state('detail'), richData).page();
  expect(teacherDetail).toContain(`data-a="exportProgress" data-v="${space.id}"`);
  expect(presentation(student, state('detail'), richData).page()).not.toContain('exportProgress');
  expect(presentation(taUser, state('detail'), richData).page()).not.toContain('exportProgress');

  const teacherMembers = presentation(teacher, state('members'), richData).page();
  expect(teacherMembers).toContain('Assistant One');
  expect(teacherMembers).toContain(`data-a="addAssistant" data-v="${space.id}"`);
  expect(teacherMembers).toContain('data-a="removeAssistant" data-v="ta-1"');
  const requests = presentation(
    teacher,
    { ...state('detail'), section: 'supplements' },
    richData,
  ).page();
  expect(teacherMembers).not.toContain('Insufficient evidence');
  expect(requests).toContain(c.pendingStatus.REJECTED);
  expect(requests).toContain('Insufficient evidence');

  const taMembers = presentation(taUser, state('members'), richData).page();
  expect(taMembers).not.toContain('addAssistant');
  expect(taMembers).not.toContain('removeAssistant');

  const adminWallet = presentation(admin, state('wallet'), richData).page();
  expect(adminWallet).toContain('data-a="rejectSupplement" data-v="sup-pending"');
  expect(adminWallet).toContain(c.pendingStatus.REJECTED);
  expect(adminWallet).toContain('data-a="editPolicy"');

  const studentAccount = presentation(student, state('account'), richData).page();
  expect(studentAccount).toContain('id="student-account-host"');
  expect(studentAccount).toContain(c.studentAccountNav);
});

it('renders admission, claims, invites, teams hosts, groupWork badge, and hides ~pending placeholders', () => {
  const taUser: SessionUser = { ...student, userId: 'ta-1', account: 'TA01', role: 'TA' };
  const groupAsgn = { ...assignment, id: 'grp-asgn', title: 'Group Project', groupWork: true };
  const customData: CampusData = {
    ...data,
    accounts: [
      {
        id: 'u-pending',
        account: '~pending:998877',
        displayName: 'Pending Student',
        role: 'STUDENT',
        status: 'ACTIVE',
      },
      {
        id: 'u-real',
        account: 'T001',
        displayName: 'Teacher One',
        role: 'TEACHER',
        status: 'ACTIVE',
      },
    ],
    items: [
      {
        ...space,
        assignments: [groupAsgn],
      },
    ],
  };

  expect(presentation(teacher, state('claims'), customData).page()).toContain(
    'id="identity-claims-host"',
  );
  expect(presentation(admin, state('claims'), customData).page()).toContain(
    'id="identity-claims-host"',
  );
  expect(presentation(student, state('invites'), customData).page()).toContain(
    'id="student-invites-host"',
  );

  const teacherDetail = presentation(teacher, state('detail'), customData).page();
  expect(presentation(teacher, state('members'), customData).page()).toContain(
    'id="space-admission-host"',
  );
  expect(teacherDetail).toContain('id="space-teams-host"');
  expect(teacherDetail).toContain(c.groupWorkBadge);

  const studentDetail = presentation(student, state('detail'), customData).page();
  expect(studentDetail).not.toContain('id="space-admission-host"');
  expect(studentDetail).toContain('id="space-teams-host"');

  const taDetail = presentation(taUser, state('detail'), customData).page();
  expect(taDetail).not.toContain('id="space-admission-host"');
  expect(taDetail).not.toContain('id="space-teams-host"');

  const accountsHtml = presentation(admin, state('accounts'), customData).page();
  expect(accountsHtml).toContain('Pending Student');
  expect(accountsHtml).not.toContain('~pending:998877');
});

it('forbids CSV roster import on projects while preserving members and targeted invites, and hides raw space IDs on focus cards (QA-02 / QA-03)', () => {
  const projectSpace: Space = {
    ...space,
    id: 'db-proj-cuid-987654',
    name: 'Capstone Film',
    type: 'PROJECT',
    view: {
      ...space.view,
      id: 'db-proj-cuid-987654',
      name: 'Capstone Film',
      type: 'PROJECT',
    },
  };
  const courseSpace: Space = {
    ...space,
    id: 'db-course-cuid-123456',
    name: 'Cinematography 101',
    type: 'COURSE',
    view: {
      ...space.view,
      id: 'db-course-cuid-123456',
      name: 'Cinematography 101',
      type: 'COURSE',
    },
  };
  const mixedData: CampusData = {
    ...data,
    items: [projectSpace, courseSpace],
  };

  const projectMembers = presentation(
    teacher,
    { ...initialUI(), activeSpaceId: projectSpace.id, page: 'members' },
    mixedData,
  ).page();
  expect(projectMembers).not.toContain('data-a="import"');
  expect(projectMembers).toContain('S2401');
  expect(projectMembers).toContain('data-a="editCap"');
  expect(projectMembers).toContain('id="space-admission-host"');

  const emptyProjectMembers = presentation(
    teacher,
    { ...initialUI(), activeSpaceId: projectSpace.id, page: 'members' },
    {
      ...mixedData,
      items: [{ ...projectSpace, view: { ...projectSpace.view, members: [] } }],
    },
  ).page();
  expect(emptyProjectMembers).not.toContain('data-a="import"');
  expect(emptyProjectMembers).toContain(c.emptyProjectMembers);

  const courseMembers = presentation(
    teacher,
    { ...initialUI(), activeSpaceId: courseSpace.id, page: 'members' },
    mixedData,
  ).page();
  expect(courseMembers).toContain('data-a="import"');

  const studentHome = presentation(
    student,
    { ...initialUI(), activeSpaceId: projectSpace.id, page: 'home' },
    mixedData,
  ).page();
  expect(studentHome).toContain('Capstone Film');
  expect(studentHome).toContain(c.project);
  expect(studentHome).not.toContain('class="spacecode">db-proj-cuid-987654<');
  expect(studentHome).not.toContain('class="spacecode">db-course-cuid-123456<');
});

it('B2 progress classifies the latest visible submission once and combines status and identity', () => {
  const ui = { ...state('detail'), progressFilter: 'pending' };
  const latest = { ...space.submissions[0]!, id: 'new', workflowRunId: 'other', review: null };
  const item = {
    ...space,
    submissions: [latest, ...space.submissions],
    runs: [{ ...run, id: 'other' }, ...space.runs],
  };
  const page = () =>
    presentation(teacher, ui, { ...data, items: [item] })
      .page()
      .split('class="card class-progress"')[1]!;
  const rows = () => page().split('id="classProgressList"')[1]!;
  expect(page()).toContain(formatCopy(c.progressSummary, { total: 2, submitted: 1, graded: 0 }));
  expect(rows()).toContain('data-v="new"');
  expect(rows()).not.toMatch(/S2402|S2403|data-v="work"/);
  ui.studentFilter = 's2402';
  expect(rows()).not.toMatch(/S2401|S2402/);
  ui.progressFilter = 'none';
  expect(rows()).toContain('S2402');
  ui.studentFilter = 'alex';
  expect(rows()).not.toContain('S2401');
  ui.monitor = 'editing';
  expect(rows()).toContain('S2401');
});
it('B2 progress keeps in-flight, unsubmitted and abnormal attempts distinct from zero scores', () => {
  const ui = { ...state('detail'), progressFilter: 'graded' };
  const peer = { ...run, id: 'peer', studentId: 'internal-b' };
  const item = { ...space, runs: [peer, ...space.runs] };
  const rows = () =>
    presentation(teacher, ui, { ...data, items: [item] })
      .page()
      .split('id="classProgressList"')[1]!;
  expect(rows()).toContain('S2401');
  expect(rows()).not.toContain('S2402');
  for (const [status, group] of [
    ['QUEUED', 'active'],
    ['RUNNING', 'active'],
    ['TRANSFERRING', 'active'],
    ['SUCCEEDED', 'ready'],
    ['FAILED', 'issue'],
    ['UNKNOWN_TIMEOUT', 'issue'],
    ['CANCELLED', 'issue'],
    ['PARTIAL_SUCCEEDED', 'issue'],
  ] as const) {
    peer.status = status;
    ui.progressFilter = group;
    expect(rows()).toContain('S2402');
    expect(rows()).not.toContain('S2401');
    ui.progressFilter = 'pending';
    expect(rows()).not.toContain('S2402');
  }
});

it('B2 gallery filters by exact expiry, scope and media while preserving original file identity', () => {
  const now = Date.parse('2026-12-31T18:10:00.000Z');
  const until = (delta: number) => new Date(now + delta).toISOString();
  const week = 7 * 86400000;
  const make = (id: string, contentType: string, delta: number) => ({
    id,
    contentType,
    byteLength: '321',
    retainUntil: until(delta),
  });
  const node = run.nodes[0]!;
  const media = [
    make('old', 'video/mp4', 0),
    make('soon', 'image/png', week),
    make('later', 'audio/wav', week + 1),
  ];
  const here = { ...space, runs: [{ ...run, nodes: [{ ...node, assets: media }] }] };
  const there = {
    ...space,
    id: 'project',
    name: 'Project',
    runs: [{ ...run, id: 'next', nodes: [{ ...node, assets: [make('other', 'image/png', 1)] }] }],
  };
  const ui = {
    ...state('gallery'),
    gallerySpace: 'all',
    galleryType: 'all',
    galleryExpiry: 'all',
    gallerySelection: new Set(['old', 'missing']),
    gallerySelected: false,
  };
  const html = () => presentation(student, ui, { ...data, items: [here, there] }).page();
  const files = () =>
    [...html().matchAll(/href="\/api\/v1\/assets\/([^/]+)\/content"/g)].map((m) => m[1]).sort();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    expect(files()).toEqual(['later', 'old', 'other', 'soon']);
    expect(html()).toContain('2027/01/01');
    ui.galleryExpiry = 'soon';
    expect(files()).toEqual(['other', 'soon']);
    ui.gallerySpace = space.id;
    expect(files()).toEqual(['soon']);
    ui.galleryType = 'audio';
    expect(files()).toEqual([]);
    ui.galleryExpiry = 'later';
    expect(files()).toEqual(['later']);
    ui.galleryExpiry = 'expired';
    ui.galleryType = 'video';
    expect(files()).toEqual(['old']);
    ui.gallerySelected = true;
    ui.galleryExpiry = ui.galleryType = 'all';
    expect(files()).toEqual(['old']);
    expect(html()).not.toContain('missing');
  } finally {
    clock.mockRestore();
  }
});

it('keeps the first navigation group specific to the signed-in role', () => {
  expect(menus.STUDENT.slice(0, 4)).toEqual(['home', 'spaces', 'studio', 'gallery']);
  expect(menus.TEACHER.slice(0, 3)).toEqual(['home', 'spaces', 'reviews']);
  expect(menus.SCHOOL_ADMIN.slice(0, 4)).toEqual(['home', 'spaces', 'wallet', 'ledger']);
  expect(menus.TA).toEqual(['home', 'spaces', 'members', 'reviews']);
  for (const pages of Object.values(menus)) expect(new Set<string>(pages).size).toBe(pages.length);
});

it('offers a single pending assignment on home and all assignments before space details', () => {
  const fixture = { ...data, items: [{ ...space, submissions: [], canManage: false }] };
  const home = presentation(student, state('home'), fixture).page();
  expect(home.match(/data-a="launch"/g)).toHaveLength(1);
  expect(home).toContain('data-v="course|lighting"');
  expect(home).not.toContain('data-a="openStudio"');
  const detail = presentation(student, state('detail'), fixture).page();
  expect(detail.match(/data-a="launch"/g)).toHaveLength(2);
  expect(detail.indexOf('class="asgn-list"')).toBeLessThan(detail.indexOf(c.myWallet));
  expect(
    presentation(teacher, state('spaces'), data)
      .page()
      .match(/data-a="create"/g),
  ).toHaveLength(1);
});

it('retains a screen-reader heading for each navigation destination and visible detail titles', () => {
  for (const user of [student, teacher, admin, { ...teacher, role: 'TA' as const }]) {
    for (const page of menus[user.role as keyof typeof menus]) {
      expect(presentation(user, state(page), data).page(), page).toMatch(
        /<h1 class="sr-only">[^<]+<\/h1>/,
      );
    }
  }
  expect(presentation(teacher, state('detail'), data).page()).toContain('<h1>Course</h1>');
  expect(presentation(student, { ...state('task'), task: run.id }, data).page()).toContain(
    '<h1>' + c.task + '</h1>',
  );
});

it('places creation, export and studio actions next to their controls', () => {
  const render = (page: Page, user = teacher) => presentation(user, state(page), data).page();
  expect(render('home')).toMatch(/class="library".*?data-a="create".*?data-v="spaces"/);
  expect(render('spaces')).toMatch(/catalog-filters.*?data-a="search".*?data-a="create"/);
  expect(render('ledger', admin)).toMatch(/ledger-filters.*?data-v="filtered"/);
  expect(render('studio')).toMatch(
    /studio-toolbar.*?spacePick.*?wallet-chip.*?studio-modes.*?data-a="space".*?studio-grid/,
  );
});

it('keeps preview and feedback together when switching or filtering submissions', () => {
  const other = { ...space.submissions[0]!, id: 'second', workflowRunId: null, review: null };
  const items = [{ ...space, submissions: [...space.submissions, other] }];
  const render = (filter: string) =>
    presentation(teacher, { ...state('reviews'), reviewPick: 'second', filter }, { ...data, items })
      .page()
      .split('review-details')[1];
  expect(render('all')).toContain('data-v="second"');
  expect(render('REVIEWED')).toContain('data-v="work"');
  expect(render('REVIEWED')).toContain('delivery-preview');
});

it('distinguishes repeat submissions and marks only the current review card', () => {
  const second = { ...space.submissions[0]!, id: 'second', workflowRunId: 'later-draft' };
  const items = [{ ...space, submissions: [...space.submissions, second] }];
  for (const reviewPick of ['work', 'second']) {
    const html = presentation(
      teacher,
      { ...state('reviews'), reviewPick },
      { ...data, items },
    ).page();
    const picker = html.split('id="reviewPick"')[1]!.split('</select>')[0]!;
    expect(picker).toContain('Lighting · Alex · #ered');
    expect(picker).toContain('Lighting · Alex · #raft');
    const cards = html.match(/<article class="review-card"[^>]*>[\s\S]*?<\/article>/g) ?? [];
    expect(cards).toHaveLength(2);
    const current = cards.filter((card) => card.includes('aria-current="true"'));
    expect(current).toHaveLength(1);
    expect(current[0]).toContain('data-v="' + reviewPick + '"');
  }
});

it('groups actionable work, keeps the submitted asset and limits the initial task list', () => {
  const pending = {
    ...space,
    pendingCount: 2,
    submissions: [{ ...space.submissions[0]!, review: null }],
  };
  const snapshot = {
    ...data,
    pendingCount: 1,
    items: [
      pending,
      { ...pending, id: 'second' },
      { ...pending, id: 'proj', type: 'PROJECT' as const },
    ],
  };
  const html = presentation(teacher, state('home'), snapshot).page();
  expect(html.match(/class="ia-action"/g)).toHaveLength(4);
  expect(html).toContain('<strong>2</strong><span>' + c.ia.pendingGrade);
  expect(html).toContain('<strong>6</strong><span>' + c.ia.pendingMembers);
  expect(html).toContain('data-v="review|course|pending"');
  expect(html).toContain('data-v="review|proj|pending"');
  expect(html).toContain('data-a="work" data-v="work"');
  expect(html).toContain('/api/v1/assets/original/content?preview=1');
  expect(html).toContain('Alex');
  expect(html.split('<details>')[0]!.match(/class="ia-task"/g)).toHaveLength(4);
  expect(html.match(/class="ia-task"/g)).toHaveLength(6);
  expect(html).toContain('max="2" value="1"');
  expect(html).not.toContain('<aside>');
});
it('shows warnings only at low absolute or proportional balances', () => {
  const render = (left: string, total: string) =>
    presentation(teacher, state('home'), {
      ...data,
      items: [
        { ...space, view: { ...space.view, poolAvailablePoints: left, budgetPoints: total } },
      ],
    }).page();
  for (const [left, total] of [
    ['0', '0'],
    ['200', '400'],
    ['300', '1500'],
  ] as const)
    expect(render(left, total)).toContain(c.ia.reminders);
  for (const left of ['2400', '11818']) {
    const html = render(left, '11900');
    expect(html).not.toContain('<aside>');
    expect(html).not.toContain('class="ia-action"');
    expect(html).toContain(c.ia.clearInbox);
  }
});

it('distinguishes two pending requests even with identical space and amount', () => {
  const supplements = ['first', 'second'].map((id) => ({
    id,
    registeredBy: 'ta',
    responsibleTeacherId: 'teacher',
    requestedPoints: 3000,
    evidence: 'Request ' + id,
    status: 'PENDING' as const,
    approvedBy: null,
  }));
  const html = presentation(admin, state('home'), {
    ...data,
    items: [{ ...space, supplements }],
  }).page();
  const links = [...html.matchAll(/data-a="detailFunds" data-v="([^"]+)"/g)];
  expect(links.map((m) => JSON.parse(m[1]!.replaceAll('&quot;', '"')))).toEqual([
    [space.id, 'first'],
    [space.id, 'second'],
  ]);
  expect(html).toContain('Request second');
});
