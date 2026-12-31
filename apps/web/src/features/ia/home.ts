import type { Pending } from './admission.js';
type Space = BaseSpace & Pending;
type CampusData = Omit<BaseData, 'items'> & Pending & { items: Space[] };
import { COPY } from '@campus-ai/shared';
import type { Views } from 'virtual:campus-prototype';
import {
  c,
  formatPoints,
  type Space as BaseSpace,
  type CampusData as BaseData,
} from '../../adapters/campus-data.js';
import { formatDueAt, isPastDue } from '../../adapters/contracts.js';
import { available, link, stats, kind, type UI } from './spaces.js';
import type { CampusRole } from '../../adapters/prototype-views.js';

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
function inbox(v: Views, data: CampusData, spaces: Space[]) {
  const rows: string[] = [];
  if (data.pendingCount)
    rows.push(
      v.row(
        COPY.campus.ia.claims,
        String(data.pendingCount),
        v.btn(COPY.campus.ia.view, 'nav', 'claims', 'ghost small'),
      ),
    );
  for (const s of spaces) {
    const n = stats(s).pending;
    if (n)
      rows.push(
        v.row(
          s.type === 'PROJECT' ? COPY.campus.ia.pendingAccept : COPY.campus.ia.pendingGrade,
          s.name + ' · ' + n,
          link(v, COPY.campus.ia.pending + ' ' + n, 'review', s, 'pending'),
        ),
      );
    if (s.pendingCount)
      rows.push(
        v.row(
          COPY.campus.ia.pendingMembers,
          s.name + ' · ' + s.pendingCount,
          link(v, COPY.campus.ia.check, 'members', s),
        ),
      );
  }
  return section(v, COPY.campus.ia.inbox, rows);
}
function recentWorks(v: Views, spaces: Space[]) {
  const items = spaces
    .flatMap((s) => s.submissions.map((w) => ({ s, w })))
    .sort((x, y) => Date.parse(y.w.submittedAt) - Date.parse(x.w.submittedAt))
    .slice(0, 5);
  return section(
    v,
    COPY.campus.ia.recentWorks,
    items.map(({ s, w }) =>
      v.row(
        s.assignments.find((a) => a.id === w.assignmentId)?.title ?? c.assignment,
        s.name + ' · ' + (s.view.members?.find((m) => m.userId === w.studentId)?.displayName ?? ''),
        v.btn(w.review ? COPY.campus.ia.view : COPY.campus.ia.review, 'work', w.id, 'ghost small'),
      ),
    ),
  );
}
function resources(v: Views, spaces: Space[], role: CampusRole) {
  if (role === 'TA') return '';
  return section(
    v,
    COPY.campus.ia.reminders,
    spaces
      .slice()
      .sort((a, b) => Number(available(a)) - Number(available(b)))
      .slice(0, 5)
      .map((s) =>
        v.row(
          s.name,
          Number(available(s)) < 100 ? COPY.campus.ia.low : COPY.campus.ia.available,
          link(v, formatPoints(available(s)), 'resources', s),
        ),
      ),
  );
}
export function home(v: Views, data: CampusData, ui: UI, role: CampusRole) {
  const teacher = role === 'TEACHER',
    student = role === 'STUDENT';
  const spaces = data.items.filter((s) => s.status === 'ACTIVE');
  const tasks = spaces
    .flatMap((s) =>
      s.assignments.filter((a) => a.isOpen && !isPastDue(a.dueAt)).map((a) => ({ a, s })),
    )
    .sort(
      (x, y) =>
        (x.a.dueAt ? Date.parse(x.a.dueAt) : Infinity) -
        (y.a.dueAt ? Date.parse(y.a.dueAt) : Infinity),
    );
  const first = tasks.find(({ s, a }) => !stats(s, a).submitted);
  const recent = ui.recent.length
    ? ui.recent.flatMap((id) => data.items.filter((s) => s.id === id))
    : spaces.slice(0, 3);
  const term = data.terms.find((t) => t.id === data.semesterId)?.termCode ?? COPY.campus.ia.home;
  const main =
    (teacher ? guide(v, spaces) : '') +
    (!student ? inbox(v, data, spaces) : '') +
    section(
      v,
      student ? COPY.campus.ia.myTasks : COPY.campus.ia.ongoing,
      tasks.map(({ s, a }) => {
        const n = stats(s, a);
        const progress = teacher ? ' · ' + n.submitted + ' / ' + n.members : '';
        const action =
          student && first?.a.id === a.id
            ? v.btn(COPY.campus.ia.launch, 'launch', s.id + '|' + a.id)
            : link(v, teacher ? COPY.campus.ia.progress : COPY.campus.ia.view, 'overview', s, a.id);
        return v.row(a.title, s.name + progress + ' · ' + formatDueAt(a.dueAt), action);
      }),
    ) +
    (teacher ? recentWorks(v, spaces) : '');
  const aside =
    section(
      v,
      COPY.campus.ia.recent,
      recent.map((s) =>
        v.row(s.name, kind(s), v.btn(COPY.campus.ia.enter, 'space', s.id, 'ghost small')),
      ),
    ) +
    resources(v, spaces, role) +
    section(
      v,
      COPY.campus.ia.upcoming,
      tasks
        .filter(({ a }) => a.dueAt && !isPastDue(a.dueAt))
        .slice(0, 5)
        .map(({ a, s }) =>
          v.row(a.title, formatDueAt(a.dueAt), link(v, COPY.campus.ia.view, 'overview', s, a.id)),
        ),
    );
  return (
    v.heading(c.home) +
    '<div class="library">' +
    v.row(
      term,
      '',
      (teacher ? v.btn('＋ ' + COPY.campus.ia.newSpace, 'create') : '') +
        v.btn(c.spaces, 'nav', 'spaces', 'ghost'),
    ) +
    '<div class="ia-home"><div>' +
    (main ||
      v.card(
        teacher ? COPY.campus.ia.firstSpace : COPY.campus.ia.spaces,
        student
          ? v.btn(COPY.campus.ia.invites, 'nav', 'invites')
          : v.btn(c.spaces, 'nav', 'spaces', 'ghost'),
      )) +
    '</div><aside>' +
    aside +
    '</aside></div></div>'
  );
}
