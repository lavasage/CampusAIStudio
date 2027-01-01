import { COPY } from '@campus-ai/shared';
import type { Views } from 'virtual:campus-prototype';
import {
  c,
  formatPoints,
  assetUrl,
  type Space,
  type CampusData,
} from '../../adapters/campus-data.js';
import { menuLabels, type CampusRole, type Page, type UI } from '../../adapters/prototype-views.js';
import { current, kind, available } from './spaces.js';

const l = COPY.workspace;
const groups: Page[][] = [
  ['accounts', 'claims', 'members', 'handover', 'brand'],
  ['wallet', 'ledger'],
];
export function localNavigation(v: Views, role: CampusRole, page: Page, scoped: boolean) {
  if (role !== 'SCHOOL_ADMIN' || scoped) return '';
  const group = groups.find((g) => g.includes(page));
  if (!group) return '';
  return (
    '<div class="ia-tabs">' +
    group.map((p) => v.btn(menuLabels[p], 'nav', p, page === p ? 'selected' : 'plain')).join('') +
    '</div>'
  );
}
export function chooseCanvas(v: Views, data: CampusData, role: CampusRole) {
  const items = data.items
    .filter((s) => s.status === 'ACTIVE')
    .map((s) =>
      v.row(
        s.name,
        kind(s) +
          ' · ' +
          (current(s)?.title ?? l.unnamed) +
          ' · ' +
          formatPoints(available(s)) +
          ' ' +
          c.pay,
        v.btn(COPY.campus.ia.launch, 'openStudio', s.id),
      ),
    );
  return (
    v.heading(l.choose) +
    v.card(
      l.choose,
      items.join('') || v.empty(c.noSpace),
      role === 'TEACHER'
        ? v.btn(COPY.campus.ia.newSpace, 'create')
        : v.btn(c.invitesNav, 'nav', 'invites', 'ghost'),
    )
  );
}
export function studioTools(main: HTMLElement, state: UI, s?: Space) {
  const bar = main.querySelector('.studio-toolbar');
  if (!bar || !s) return;
  const tools = document.createElement('div');
  tools.className = 'canvas-actions';
  function button(label: string, action: string, value = '', style = 'ghost small') {
    const el = document.createElement('button');
    el.type = 'button';
    el.dataset.a = action;
    el.dataset.v = value;
    el.textContent = label;
    el.className = style;
    tools.append(el);
  }
  for (const mode of ['canvas', 'split', 'monitor'] as const) {
    button(l[mode], 'studioLayout', mode, state.studioLayout === mode ? 'selected' : 'ghost small');
  }
  const save = main.querySelector('[data-a="savePrivate"]');
  if (save) tools.append(save);
  const last = s.runs
    .filter((r) => r.assignmentId === state.asgn)
    .flatMap((r) => r.nodes.flatMap((n) => n.assets))
    .at(0);
  if (last) {
    const link = document.createElement('a');
    link.href = assetUrl(last.id);
    link.download = '';
    link.textContent = l.export;
    link.className = 'ghost small';
    tools.append(link);
  }
  button(c.tasks, 'toggleTasks');
  bar.after(tools);
  const bottom = main.querySelector('.studio-bottom');
  if (bottom) {
    const drawer = document.createElement('details');
    drawer.className = 'task-drawer';
    const summary = document.createElement('summary');
    summary.textContent = c.workHistory;
    drawer.append(summary);
    bottom.before(drawer);
    drawer.append(bottom);
  }
}
export function library(v: Views, data: CampusData, ui: UI, student: boolean, content: string) {
  const folder = (id: string, title: string) =>
    v.btn(title, 'galleryFolder', id, id === ui.galleryFolder ? 'selected' : 'plain');
  const projects = data.items.map((s) => v.btn(s.name, 'sharedFolder', s.id, 'plain')).join('');
  return (
    '<div class="assets-layout"><nav class="asset-folders" aria-label="' +
    l.gallery +
    '">' +
    folder('all', l.generated) +
    (student ? folder('own', l.personal) + folder('submitted', c.gallery) : '') +
    v.btn(student ? c.ia.feedback : c.reviews, 'nav', 'reviews', 'plain') +
    (projects ? '<strong>' + c.sharedWorks + '</strong>' + projects : '') +
    '</nav><section class="asset-list">' +
    content +
    '</section>' +
    '<aside id="asset-details" tabindex="-1"><h2>' +
    l.details +
    '</h2></aside></div>'
  );
}
export function adminHome(v: Views, data: CampusData, claims: number, reminders: string) {
  const pending = data.items.flatMap((s) =>
    s.supplements
      .filter((m) => m.status === 'PENDING')
      .map((m) =>
        v.row(
          s.name,
          formatPoints(m.requestedPoints) + ' ' + c.pay + ' · ' + m.evidence,
          v.btn(l.processRequest, 'detailFunds', JSON.stringify([s.id, m.id]), 'ghost small'),
        ),
      ),
  );
  if (claims)
    pending.unshift(
      v.row(c.claimsNav, String(claims), v.btn(c.details, 'nav', 'claims', 'ghost small')),
    );
  const b = data.budget;
  return (
    v.heading(l.home) +
    '<div class="library">' +
    v.card(
      l.overview,
      v.metrics([
        [l.spaces, data.items.length],
        [c.accounts, data.accounts.length],
        ...(b
          ? [[c.exposure, b.exposurePoints] as const, [c.budgetTotal, b.totalPoolPoints] as const]
          : []),
      ]),
    ) +
    '<div class="ia-home"><div>' +
    v.card(l.approve, pending.join('') || v.empty(c.ia.clearInbox)) +
    '</div><aside>' +
    (reminders || v.row(c.wallet, b?.termCode ?? '', v.btn(c.details, 'nav', 'wallet'))) +
    '</aside></div></div>'
  );
}
