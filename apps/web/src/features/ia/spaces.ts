import { COPY } from '@campus-ai/shared';
import type { Views } from 'virtual:campus-prototype';
import {
  c,
  escapeHtml as esc,
  formatPoints,
  type Space,
  type CampusData,
} from '../../adapters/campus-data.js';
import type { initialUI, CampusRole } from '../../adapters/prototype-views.js';
import { formatDueAt, isPastDue } from '../../adapters/contracts.js';

export type UI = ReturnType<typeof initialUI>;
export type Task = Space['assignments'][number];
export function stats(s: Space, a?: Task) {
  const members = (s.view.members ?? s.roster ?? []).filter(
    (m) => m.status === 'ACTIVE' || m.status === 'PENDING_EXIT',
  ).length;
  const works = s.submissions.filter((w) => !a || w.assignmentId === a.id);
  const latest = new Map(
    works
      .slice()
      .reverse()
      .map((w) => [w.assignmentId + '|' + w.studentId, w]),
  );
  const reviewed = [...latest.values()].filter((w) => w.review).length;
  return { members, submitted: latest.size, pending: latest.size - reviewed, reviewed };
}
export function available(s: Space) {
  const v = s.view;
  return (
    v.myAvailablePoints ??
    v.poolAvailablePoints ??
    v.unallocatedPoints ??
    String(BigInt(v.budgetPoints ?? 0) - BigInt(v.frozenPoints ?? 0) - BigInt(v.settledPoints ?? 0))
  );
}
export const current = (s: Space) =>
  s.assignments.find((a) => a.isOpen && !isPastDue(a.dueAt)) ?? s.assignments.find((a) => a.isOpen);
export const kind = (s: Space) =>
  s.type === 'COURSE' ? COPY.campus.ia.course : COPY.campus.ia.project;
const status = (s: Space) => (s.status === 'ACTIVE' ? c.active : c.archived);
export const link = (v: Views, label: string, section: string, s: Space, task = '') =>
  v.btn(label, 'section', [section, s.id, task].join('|'), 'ghost small');
export function spaceCard(s: Space, list: boolean, role: CampusRole) {
  const a = current(s),
    n = stats(s, a),
    points = available(s);
  const progress =
    role === 'STUDENT'
      ? n.submitted
        ? COPY.campus.ia.submitted
        : COPY.campus.ia.missing
      : role !== 'TEACHER'
        ? n.members + ' ' + COPY.campus.ia.people
        : n.members +
          ' ' +
          COPY.campus.ia.people +
          ' · ' +
          n.submitted +
          ' / ' +
          n.members +
          ' ' +
          COPY.campus.ia.submit;
  const pending = role === 'TEACHER' ? ' · ' + stats(s).pending + ' ' + COPY.campus.ia.pending : '';
  const cells = [
    '<strong>' + esc(s.name) + '</strong><small>' + kind(s) + ' · ' + status(s) + '</small>',
    esc(a?.title ?? COPY.campus.ia.noTask),
    progress + pending,
    '<span class="' +
      (Number(points) < 100 ? 'low' : '') +
      '">' +
      formatPoints(points) +
      ' ' +
      COPY.campus.ia.available +
      '</span>',
  ];
  return (
    '<button class="ia-space ' +
    (list ? 'ia-row' : '') +
    '" data-a="space" data-v="' +
    esc(s.id) +
    '">' +
    cells.map((x) => '<span>' + x + '</span>').join('') +
    '<b>' +
    COPY.campus.ia.enterSpace +
    ' →</b></button>'
  );
}
function segment(v: Views, key: string, selected: string, options: [string, string][]) {
  return (
    '<div class="ia-segment">' +
    options
      .map(([id, label]) => v.btn(label, key, id, id === selected ? 'selected' : 'plain'))
      .join('') +
    '</div>'
  );
}
export function catalog(v: Views, data: CampusData, ui: UI, role: CampusRole) {
  const list = ui.layout === 'list';
  const rows = data.items.filter(
    (s) =>
      (ui.filter === 'all' || s.type === ui.filter) &&
      (ui.spaceStatus === 'all' || ui.spaceStatus === s.status) &&
      [s.name, s.ownerName, s.id].join(' ').toLowerCase().includes(ui.query.trim().toLowerCase()),
  );
  return (
    v.heading(c.spaces) +
    '<div class="ia-tools catalog-filters">' +
    segment(v, 'kind', ui.filter, [
      ['all', COPY.campus.ia.all],
      ['COURSE', COPY.campus.ia.course],
      ['PROJECT', COPY.campus.ia.projects],
    ]) +
    '<input id="searchText" type="search" aria-label="' +
    COPY.campus.ia.search +
    '" placeholder="' +
    COPY.campus.ia.placeholder +
    '" value="' +
    esc(ui.query) +
    '">' +
    v.btn(COPY.campus.ia.query, 'search', '', 'ghost') +
    '<label><span class="sr-only">' +
    COPY.campus.ia.status +
    '</span>' +
    v.sel(
      'spaceStatus',
      [
        ['all', COPY.campus.ia.allStatus],
        ['ACTIVE', c.active],
        ['ARCHIVED', c.archived],
      ],
      ui.spaceStatus,
    ) +
    '</label>' +
    segment(v, 'layout', ui.layout, [
      ['cards', COPY.campus.ia.cards],
      ['list', COPY.campus.ia.list],
    ]) +
    (role === 'TEACHER' ? v.btn('＋ ' + COPY.campus.ia.newSpace, 'create') : '') +
    '</div>' +
    (rows.length
      ? '<div class="' +
        (list ? 'ia-list' : 'ia-cards') +
        '">' +
        (list
          ? '<div class="ia-row ia-head"><span>' +
            COPY.campus.ia.space +
            '</span><span>' +
            COPY.campus.ia.current +
            '</span><span>' +
            COPY.campus.ia.progressLabel +
            '</span><span>' +
            COPY.campus.ia.resource +
            '</span><span>' +
            COPY.campus.ia.actions +
            '</span></div>'
          : '') +
        rows.map((s) => spaceCard(s, list, role)).join('') +
        '</div>'
      : v.empty(COPY.campus.ia.noResults))
  );
}
function summary(s: Space) {
  const n = stats(s),
    open = s.assignments.filter((a) => a.isOpen && !isPastDue(a.dueAt));
  const missing = open.reduce((sum, a) => sum + Math.max(0, n.members - stats(s, a).submitted), 0);
  return (
    '<div class="ia-summary">' +
    (s.type === 'PROJECT'
      ? [
          COPY.campus.ia.stage + ' ' + esc(current(s)?.title ?? '—'),
          COPY.campus.ia.projectMembers + ' ' + n.members,
          COPY.campus.ia.pendingAccept + ' ' + n.pending,
          COPY.campus.ia.available + ' ' + formatPoints(available(s)),
        ]
      : [
          COPY.campus.ia.classMembers + ' ' + n.members,
          COPY.campus.ia.activeTasks + ' ' + open.length,
          COPY.campus.ia.awaiting + ' ' + n.pending,
          COPY.campus.ia.missing + ' ' + missing,
        ]
    ).join('　·　') +
    '</div>'
  );
}
export function assignmentTable(v: Views, s: Space, teacher: boolean) {
  const project = s.type === 'PROJECT';
  const rows = s.assignments.map((a) => {
    const n = stats(s, a);
    const state = a.isOpen
      ? isPastDue(a.dueAt)
        ? COPY.campus.ia.overdue
        : COPY.campus.ia.active
      : c.closed;
    const actions =
      v.btn(COPY.campus.ia.view, 'viewAssignment', a.id, 'ghost small') +
      (teacher
        ? link(v, project ? COPY.campus.ia.accept : COPY.campus.ia.grade, 'review', s, a.id)
        : '') +
      (s.canManage
        ? v.btn(COPY.campus.ia.edit, 'editAssignment', a.id, 'ghost small') +
          v.btn(
            project
              ? a.isOpen
                ? COPY.screening.closeStage
                : COPY.screening.openStage
              : a.isOpen
                ? c.closeAssignment
                : c.openAssignment,
            'toggleAssignmentOpen',
            a.id,
            'ghost small',
          )
        : '');
    return [
      '<h3>' +
        esc(a.title) +
        '</h3>' +
        (a.groupWork ? v.badge(project ? COPY.screening.groupStage : c.groupWorkBadge) : ''),
      v.badge(state, a.isOpen && isPastDue(a.dueAt) ? 'warn' : 'neutral'),
      teacher ? n.submitted + ' / ' + n.members : '—',
      teacher ? n.reviewed + ' / ' + n.submitted : '—',
      esc(formatDueAt(a.dueAt)),
      v.actions(actions),
    ];
  });
  return (
    (teacher ? summary(s) : '') +
    v.card(
      project ? COPY.campus.ia.stages : COPY.campus.ia.assignments,
      v.table(
        [
          COPY.campus.ia.name,
          COPY.campus.ia.status,
          COPY.campus.ia.submissions,
          project ? COPY.campus.ia.acceptance : COPY.campus.ia.grades,
          COPY.campus.ia.due,
          COPY.campus.ia.actions,
        ],
        rows,
        project ? COPY.screening.noStage : c.noAssignment,
      ),
      s.canManage
        ? v.btn(
            project ? '＋ ' + COPY.campus.ia.newStage : '＋ ' + COPY.campus.ia.publish,
            'publish',
          )
        : '',
      'ia-assignments',
    )
  );
}
function tabs(v: Views, s: Space, selected: string, role: CampusRole) {
  const project = s.type === 'PROJECT';
  const options: [string, string][] = [
    ['overview', COPY.campus.ia.overview],
    ['assignments', project ? COPY.campus.ia.manageStages : COPY.campus.ia.manageTasks],
    [
      'review',
      role === 'STUDENT'
        ? COPY.campus.ia.feedback
        : project
          ? COPY.campus.ia.acceptWorks
          : COPY.campus.ia.reviewTasks,
    ],
    ['members', COPY.campus.ia.members],
    ['resources', COPY.campus.ia.resources],
  ];
  return (
    '<div class="ia-tabs">' +
    options
      .filter(([id]) =>
        role === 'STUDENT' ? ['overview', 'review', 'resources'].includes(id) : true,
      )
      .map(([id, label]) =>
        v.btn(label, 'section', id + '|' + s.id, selected === id ? 'selected' : 'plain'),
      )
      .join('') +
    '</div>'
  );
}
export function context(v: Views, s: Space, role: CampusRole, pick: string, selected: string) {
  const more =
    (role === 'TEACHER' && s.canManage
      ? v.btn(c.spaceDaily, 'dailyLimit', s.id, 'ghost small') +
        v.btn(c.renameSpace, 'renameSpace', s.id, 'ghost small') +
        v.btn(c.exportProgressCsv, 'exportProgress', s.id, 'ghost small')
      : '') +
    (role === 'SCHOOL_ADMIN'
      ? v.btn(c.archive, 'archive', s.id, 'ghost small', s.status !== 'ACTIVE')
      : '');
  return (
    '<div class="ia-context"><div class="ia-tools">' +
    v.btn('← ' + c.spaces, 'nav', 'spaces', 'ghost small') +
    '<h1>' +
    esc(s.name) +
    '</h1>' +
    v.badge(kind(s), 'neutral') +
    v.badge(status(s), 'neutral') +
    pick +
    '<strong>' +
    formatPoints(available(s)) +
    ' ' +
    COPY.campus.ia.available +
    '</strong>' +
    (role === 'TEACHER' || role === 'STUDENT'
      ? v.btn(COPY.campus.ia.launch, 'openStudio', s.id)
      : '') +
    (more
      ? '<details class="personal"><summary>' +
        COPY.campus.ia.more +
        '</summary><div>' +
        more +
        '</div></details>'
      : '') +
    '</div>' +
    tabs(v, s, selected, role) +
    '</div>'
  );
}
