import { COPY } from '@campus-ai/shared';
import type { Views } from 'virtual:campus-prototype';
import { c, escapeHtml as esc, formatPoints, type Space } from '../../adapters/campus-data.js';
import { sanitizePublicIdentifier } from '../../adapters/auth-contracts.js';
import type { SpaceAdmissionView } from '../../adapters/admission-contracts.js';
import type { CampusRole } from '../../adapters/prototype-views.js';
import type { Pending } from '../ia/admission.js';
type Roster = SpaceAdmissionView['roster'];
type Member = NonNullable<Space['view']['members']>[number];
function memberRow(v: Views, s: Space, m: Member, role: CampusRole, roster: Roster) {
  const id = m.userId,
    number = sanitizePublicIdentifier(m.studentNumber, c.absent);
  const teacher = role === 'TEACHER' && s.canManage;
  const editable =
    (teacher || role === 'SCHOOL_ADMIN') && s.status === 'ACTIVE' && m.status === 'ACTIVE';
  const group = s.groups.find((g) => g.userId === id);
  const identity = roster.find((r) => r.studentNumber === number);
  const status: Record<string, string> = {
    ACTIVE: c.onRoster,
    EXITED: c.exited,
    PENDING_EXIT: c.pendingExit,
    ARCHIVED: c.archived,
  };
  const actions = editable
    ? v.btn(
        role === 'SCHOOL_ADMIN' ? COPY.screening.intervene : COPY.screening.adjust,
        'editCap',
        id,
        'ghost small',
      ) +
      (teacher && !s.groupsUnavailable ? v.btn(c.setGroup, 'assignGroup', id, 'ghost small') : '') +
      (teacher ? v.btn(c.removeMember, 'removeMember', id, 'textbtn small danger-text') : '')
    : COPY.screening.readOnly;
  return (
    '<tr class="member-row"><td><span class="avatar">' +
    esc(Array.from(m.displayName)[0] ?? '') +
    '</span>' +
    esc(m.displayName) +
    (group ? '<small class="member-group-tag">' + esc(group.groupName) + '</small>' : '') +
    '</td><td class="member-id"><span class="spacecode">' +
    esc(number) +
    '</span></td><td>' +
    (s.type === 'PROJECT' ? COPY.screening.member : COPY.screening.student) +
    '</td><td>' +
    esc(status[m.status] ?? c.absent) +
    '</td><td>' +
    (identity ? COPY.campus.admission.rosterStatuses[identity.status] : '—') +
    '</td><td>' +
    formatPoints(m.settledPoints) +
    '</td><td class="member-avail">' +
    formatPoints(m.availablePoints) +
    '</td><td><div class="actions">' +
    actions +
    '</div></td></tr>'
  );
}
function table(v: Views, s: Space, role: CampusRole) {
  const roster = (s as Space & { admissionRoster?: Roster }).admissionRoster ?? [];
  const members = s.view.members ?? [];
  const rows = members.map((m) => memberRow(v, s, m, role, roster));
  for (const r of roster.filter((r) => !members.some((m) => m.studentNumber === r.studentNumber))) {
    rows.push(
      '<tr><td>' +
        esc(r.name) +
        '</td><td>' +
        esc(sanitizePublicIdentifier(r.studentNumber, c.absent)) +
        '</td><td>' +
        COPY.screening.student +
        '</td><td>' +
        COPY.screening.roster +
        '</td><td>' +
        COPY.campus.admission.rosterStatuses[r.status] +
        '</td><td>—</td><td>—</td><td>—</td></tr>',
    );
  }
  if (role === 'TA')
    return v.table(
      [COPY.screening.name, COPY.screening.join],
      s.roster.map((m) => [esc(m.displayName), m.status === 'ACTIVE' ? c.onRoster : c.exited]),
      c.emptyRoster,
    );
  return rows.length
    ? '<div class="members-scroll"><table><thead><tr><th>' +
        COPY.screening.name +
        '</th><th>' +
        COPY.screening.number +
        '</th><th>' +
        COPY.screening.role +
        '</th><th>' +
        COPY.screening.join +
        '</th><th>' +
        COPY.screening.identity +
        '</th><th>' +
        COPY.screening.spent +
        '</th><th>' +
        COPY.screening.available +
        '</th><th>' +
        COPY.screening.actions +
        '</th></tr></thead><tbody>' +
        rows.join('') +
        '</tbody></table></div>'
    : v.empty(s.type === 'PROJECT' ? c.emptyProjectMembers : c.emptyRoster);
}
export function memberPage(
  v: Views,
  s: Space,
  role: CampusRole,
  assistants: string,
  pending?: number,
) {
  const manage = role === 'TEACHER' && s.canManage;
  const count = (n?: number) => (n ? ' (' + n + ')' : '');
  const tabs = [
    COPY.screening.members,
    ...(manage
      ? [
          COPY.screening.assistants,
          ...(s.type === 'COURSE'
            ? [COPY.screening.requests + count((s as Space & Pending).pendingCount)]
            : []),
        ]
      : []),
    ...(manage || role === 'SCHOOL_ADMIN' ? [COPY.screening.claims + count(pending)] : []),
  ];
  const buttons = tabs
    .map(
      (label, i) =>
        '<button type="button" data-member-tab="' +
        i +
        '" class="' +
        (i ? 'plain' : 'selected') +
        '">' +
        label +
        '</button>',
    )
    .join('');
  return (
    '<div class="member-tools"><div class="ia-tabs">' +
    buttons +
    '</div>' +
    (manage && s.type === 'COURSE'
      ? v.btn(COPY.screening.importRoster, 'import', s.id, 'ghost small')
      : '') +
    (manage
      ? '<button class="btn" type="button" id="invite-open" disabled>+ ' +
        COPY.screening.invite +
        '</button>'
      : '') +
    '</div>' +
    '<div data-member-pane>' +
    table(v, s, role) +
    '</div>' +
    (manage
      ? '<div data-member-pane hidden>' +
        assistants +
        '</div>' +
        (s.type === 'COURSE' ? '<div data-member-pane hidden id="request-pane"></div>' : '')
      : '') +
    '<div data-member-pane hidden id="identity-claims-host"></div>' +
    (manage ? '<div id="space-admission-host"></div>' : '')
  );
}
export function bindMembers(main: HTMLElement) {
  const buttons = main.querySelectorAll<HTMLButtonElement>('[data-member-tab]');
  buttons.forEach(
    (b, i) =>
      (b.onclick = () => {
        buttons.forEach((t) => t.classList.toggle('selected', t === b));
        main
          .querySelectorAll<HTMLElement>('[data-member-pane]')
          .forEach((el, j) => (el.hidden = i !== j));
        main.dataset.memberTab = String(i);
      }),
  );
}
export function resourceTabs(v: Views, s: Space, role: CampusRole, section: string) {
  const entries = [
    ['resources', COPY.screening.budget],
    ['ledger', COPY.screening.ledger],
    ['supplements', COPY.screening.supplements],
  ] as const;
  return (
    '<div class="ia-tabs resource-tabs">' +
    entries
      .filter(
        ([key]) => key === 'resources' || (key === 'ledger' ? role !== 'TA' : role !== 'STUDENT'),
      )
      .map(([key, label]) =>
        v.btn(label, 'section', key + '|' + s.id, key === section ? 'selected' : 'plain'),
      )
      .join('') +
    '</div>'
  );
}
