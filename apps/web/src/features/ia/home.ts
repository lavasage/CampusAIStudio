import { adminHome } from './destinations.js';
import type { Pending } from './admission.js';
type Space = BaseSpace & Pending;
type CampusData = Omit<BaseData, 'items'> & Pending & { items: Space[] };
import { COPY } from '@campus-ai/shared';
import type { Views } from 'virtual:campus-prototype';
import {
  c,
  assetUrl,
  escapeHtml as esc,
  formatPoints,
  type Space as BaseSpace,
  type CampusData as BaseData,
} from '../../adapters/campus-data.js';
import { formatDueAt, isPastDue } from '../../adapters/contracts.js';
import { available, link, stats, type Task, type UI } from './spaces.js';
import type { CampusRole } from '../../adapters/prototype-views.js';

import { mediaKind } from '../../adapters/delivery-media.js';
import './home.css';

const labels = COPY.campus.ia;
function section(v: Views, title: string, rows: string[]) {
  return rows.length ? v.card(title, rows.join('')) : '';
}
function guide(v: Views, spaces: Space[]) {
  const managed = spaces.filter((x) => x.canManage);
  const s = managed.find((x) => x.type === 'COURSE') ?? managed[0];
  if (!s) return '';
  const rows = [];
  if (!managed.some((x) => stats(x).members)) {
    if (s.type === 'COURSE')
      rows.push(
        v.row(COPY.campus.ia.importRoster, s.name, link(v, COPY.campus.ia.members, 'members', s)),
      );
    rows.push(
      v.row(COPY.campus.ia.inviteStudents, s.name, link(v, COPY.campus.ia.invite, 'members', s)),
    );
  }
  if (!managed.some((x) => Number(x.view.budgetPoints)))
    rows.push(
      v.row(COPY.campus.ia.quota, s.name, link(v, COPY.campus.ia.resources, 'resources', s)),
    );
  if (!managed.some((x) => x.assignments.length))
    rows.push(
      v.row(
        s.type === 'COURSE' ? COPY.campus.ia.firstTask : COPY.campus.ia.newStage,
        s.name,
        link(v, COPY.campus.ia.create, 'assignments', s),
      ),
    );
  return section(v, COPY.campus.ia.start, rows);
}

function button(cls: string, action: string, value: string, body: string) {
  return (
    '<button class="' +
    cls +
    '" data-a="' +
    action +
    '" data-v="' +
    esc(value) +
    '">' +
    body +
    '</button>'
  );
}
function inbox(v: Views, data: CampusData, spaces: Space[]) {
  const groups = new Map<string, { count: number; action: string; value: string }>();
  function add(label: string, count: number, action: string, value: string) {
    if (count <= 0) return;
    const group = groups.get(label);
    if (group) group.count += count;
    else groups.set(label, { count, action, value });
  }
  for (const s of spaces) {
    add(
      s.type === 'PROJECT' ? labels.pendingAccept : labels.pendingGrade,
      stats(s).pending,
      'section',
      'review|' + s.id + '|pending',
    );
  }
  add(labels.pendingClaims, data.pendingCount ?? 0, 'nav', 'claims');
  for (const s of spaces)
    add(labels.pendingMembers, s.pendingCount ?? 0, 'section', 'members|' + s.id + '|');
  if (!groups.size) return guide(v, spaces) || '<p class="ia-clear">' + labels.clearInbox + '</p>';
  return (
    '<section aria-label="' +
    labels.inbox +
    '" class="ia-actions">' +
    Array.from(groups, ([label, g]) =>
      button(
        'ia-action',
        g.action,
        g.value,
        '<strong>' +
          g.count +
          '</strong><span>' +
          label +
          '</span><span aria-hidden="true">→</span>',
      ),
    ).join('') +
    '</section>'
  );
}
function cover(s: Space, runId: string | null) {
  const assets = s.runs.find((r) => r.id === runId)?.nodes.flatMap((n) => n.assets) ?? [];
  const image = assets.filter((a) => mediaKind(a) === 'image').at(-1);
  const video = assets.filter((a) => mediaKind(a) === 'video').at(-1);
  const src = image
    ? ' style="background-image:url(&quot;' + esc(assetUrl(image.id, true)) + '&quot;)"'
    : '';
  const frame =
    !image && video
      ? '<video muted playsinline preload="metadata" src="' +
        esc(assetUrl(video.id, true)) +
        '#t=0.1"></video>'
      : '';
  return '<span class="ia-film" aria-hidden="true"><span' + src + '>' + frame + '</span></span>';
}
function recentWorks(v: Views, spaces: Space[]) {
  const items = spaces
    .flatMap((s) => s.submissions.map((w) => ({ s, w })))
    .sort((x, y) => Date.parse(y.w.submittedAt) - Date.parse(x.w.submittedAt))
    .slice(0, 4);
  if (!items.length) return '';
  return v.card(
    labels.recentWorks,
    '<div class="ia-gallery">' +
      items
        .map(({ s, w }) => {
          const title = s.assignments.find((a) => a.id === w.assignmentId)?.title ?? c.assignment;
          const name =
            s.view.members?.find((m) => m.userId === w.studentId)?.displayName ??
            COPY.roles.STUDENT;
          return button(
            'ia-work',
            'work',
            w.id,
            cover(s, w.workflowRunId) +
              '<strong>' +
              esc(title) +
              '</strong><small>' +
              esc(name) +
              ' · ' +
              esc(s.name) +
              '</small>',
          );
        })
        .join('') +
      '</div>',
  );
}
function resources(v: Views, spaces: Space[], role: CampusRole) {
  if (role === 'TA') return '';
  return section(
    v,
    labels.reminders,
    spaces
      .filter((s) => {
        const {
          myAvailablePoints,
          myLimitPoints,
          budgetPoints,
          poolAvailablePoints,
          unallocatedPoints,
        } = s.view;
        if ((myAvailablePoints ?? poolAvailablePoints ?? unallocatedPoints ?? budgetPoints) == null)
          return false;
        const left = BigInt(available(s));
        const total = myAvailablePoints != null ? myLimitPoints : budgetPoints;
        return left <= 200n || (total != null && left * 5n <= BigInt(total));
      })
      .sort((a, b) => Number(available(a)) - Number(available(b)))
      .map((s) => v.row(s.name, labels.low, link(v, formatPoints(available(s)), 'resources', s))),
  );
}
function taskRow(s: Space, a: Task, teacher: boolean, launch: boolean) {
  const { submitted, members } = stats(s, a);
  const progress = teacher
    ? '<span class="ia-meter"><progress aria-label="' +
      labels.submit +
      '" max="' +
      Math.max(1, members) +
      '" value="' +
      submitted +
      '"></progress>' +
      submitted +
      '/' +
      members +
      '</span>'
    : '';
  return button(
    'ia-task',
    launch ? 'launch' : 'section',
    (launch ? '' : 'overview|') + s.id + '|' + a.id,
    '<span><strong>' +
      esc(a.title) +
      '</strong><small>' +
      (s.type === 'PROJECT' ? c.project : labels.course) +
      ' · ' +
      esc(s.name) +
      '</small></span><span><small>' +
      esc(formatDueAt(a.dueAt)) +
      '</small>' +
      progress +
      (launch ? labels.launch : '') +
      '</span>',
  );
}
function ongoing(v: Views, spaces: Space[], role: CampusRole) {
  const tasks = spaces
    .flatMap((s) =>
      s.assignments.filter((a) => a.isOpen && !isPastDue(a.dueAt)).map((a) => ({ s, a })),
    )
    .sort(
      (x, y) =>
        (x.a.dueAt ? Date.parse(x.a.dueAt) : Infinity) -
        (y.a.dueAt ? Date.parse(y.a.dueAt) : Infinity),
    );
  if (!tasks.length) return '';
  const student = role === 'STUDENT';
  const first = student ? tasks.find(({ s, a }) => !stats(s, a).submitted) : undefined;
  const rows = tasks.map((item) => taskRow(item.s, item.a, role === 'TEACHER', first === item));
  const more =
    rows.length > 4
      ? '<details><summary>' +
        labels.moreTasks +
        ' (+' +
        (rows.length - 4) +
        ')</summary>' +
        rows.slice(4).join('') +
        '</details>'
      : '';
  return v.card(student ? labels.myTasks : labels.ongoing, rows.slice(0, 4).join('') + more);
}
export function home(v: Views, data: CampusData, ui: UI, role: CampusRole, name = '') {
  const teacher = role === 'TEACHER',
    student = role === 'STUDENT';
  const spaces = data.items.filter((s) => s.status === 'ACTIVE');
  const term = data.terms.find((t) => t.id === data.semesterId)?.termCode ?? labels.home;
  const reminders = resources(v, spaces, role);
  if (role === 'SCHOOL_ADMIN') return adminHome(v, data, data.pendingCount ?? 0, reminders);
  const todo = (teacher ? inbox(v, data, spaces) : '') + ongoing(v, spaces, role) + reminders;
  const l = COPY.workspace;
  const actions = teacher
    ? v.btn('＋ ' + labels.newSpace, 'create')
    : student
      ? v.btn(labels.invites, 'nav', 'invites', 'ghost')
      : '';
  const cards = ui.recent
    .flatMap((id) => data.items.filter((s) => s.id === id))
    .map((s) =>
      v.row(
        s.name,
        (s.type === 'PROJECT' ? c.project : labels.course) +
          ' · ' +
          formatPoints(available(s)) +
          ' ' +
          c.pay,
        v.btn(labels.enterSpace, 'space', s.id, 'ghost small') +
          (student && s.status === 'ACTIVE'
            ? v.btn(labels.launch, 'openStudio', s.id, 'btn small')
            : ''),
      ),
    );
  return (
    v.heading(c.home) +
    '<div class="library">' +
    v.row(l.greet + name, term, actions) +
    '<div class="ia-home"><div><section class="workspace-projects">' +
    v.card(
      l.objects,
      cards.join('') || v.empty(c.noSpace),
      v.btn(c.spaces, 'nav', 'spaces', 'ghost'),
    ) +
    '</section>' +
    (teacher ? recentWorks(v, spaces) : '') +
    '</div><section aria-labelledby="workspace-inbox"><h2 id="workspace-inbox">' +
    l.inbox +
    '</h2>' +
    (todo || v.empty(labels.clearInbox)) +
    '</section></div></div>'
  );
}
