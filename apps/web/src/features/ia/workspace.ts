import { CanvasActivity } from '../../state/canvasActivity.js';
import { COPY, type SessionUser } from '@campus-ai/shared';
import { type CampusData, type Draft } from '../../adapters/campus-data.js';
import {
  initialUI,
  menuLabels,
  menus,
  type UI,
  type Page,
  type CampusRole,
} from '../../adapters/prototype-views.js';
import type { canvasControls } from '../../adapters/canvas.js';
import type { studioDrafts } from '../../adapters/studio-board.js';
import { WorkspaceTabs } from '../../state/workspaceTabs.js';
import { current } from './spaces.js';
import { recent } from './chrome.js';
import type { Branch } from '../studio/StudioBranches.js';
type Camera = ReturnType<typeof canvasControls>;
type Boards = ReturnType<typeof studioDrafts>;
type Target = { page: Page; space?: string; assignment?: string; task?: string; section?: string };
export type GraphState = { nodes: Branch[]; list: boolean };
const viewKeys = [
  'section',
  'monitor',
  'reviewAssignment',
  'reviewPick',
  'wallSpace',
  'wallTask',
  'wallSearch',
  'filter',
  'query',
  'studentFilter',
  'progressFilter',
  'filterSpace',
  'filterEvent',
  'filterActor',
  'ledgerFrom',
  'ledgerUntil',
  'ledgerTask',
  'ledgerSort',
  'task',
  'galleryType',
  'galleryExpiry',
  'gallerySpace',
  'gallerySelected',
  'gallerySelection',
  'galleryFolder',
  'studioLayout',
  'spaceStatus',
  'layout',
] as const;
type PageState = Pick<UI, (typeof viewKeys)[number]>;
function viewOf(state: UI): PageState {
  return Object.fromEntries(viewKeys.map((key) => [key, state[key]])) as PageState;
}
const canvasId = (space: string, assignment: string) =>
  'studio:' + JSON.stringify([space, assignment]);
function resolve(id: string, data: CampusData, role: CampusRole): Target | undefined {
  const can = (page: string) => (menus[role] as readonly string[]).includes(page);
  if (id === 'choose' && can('studio')) return { page: 'studio' };
  if (id.startsWith('space:')) {
    const space = id.slice(6);
    if (data.items.some((s) => s.id === space)) return { page: 'detail', space };
  }
  if (id.startsWith('task:') && can('tasks')) {
    const task = id.slice(5);
    for (const s of data.items) {
      const run = s.runs.find((r) => r.id === task);
      if (run) return { page: 'task', space: s.id, assignment: run.assignmentId, task };
    }
  }
  if (id.startsWith('studio:') && can('studio')) return canvasTarget(id, data);
  if (can(id) && id !== 'studio') return { page: id as Page };
}
function canvasTarget(id: string, data: CampusData): Target | undefined {
  try {
    const [space, assignment] = JSON.parse(id.slice(7));
    const s = data.items.find((x) => x.id === space && x.status === 'ACTIVE');
    if (
      s &&
      canvasId(space, assignment) === id &&
      (assignment === '' ? !current(s) : s.assignments.some((a) => a.id === assignment && a.isOpen))
    )
      return { page: 'studio', space, assignment };
  } catch {
    return undefined;
  }
}
function describe(id: string, target: Target, data: CampusData) {
  const s = data.items.find((x) => x.id === target.space);
  if (id === 'choose') return COPY.workspace.choose;
  if (s && target.page === 'studio')
    return (
      COPY.workspace.canvas +
      ' · ' +
      s.name +
      ' / ' +
      (s.assignments.find((a) => a.id === target.assignment)?.title ?? COPY.workspace.unnamed)
    );
  if (target.task) return menuLabels.task + ' · ' + target.task.slice(-6);
  if (s) return s.name;
  if (target.page === 'home' || target.page === 'gallery') return COPY.workspace[target.page];
  return menuLabels[target.page];
}
type TabState = {
  target: Target;
  view?: PageState;
  top?: number;
  camera?: ReturnType<Camera['snapshot']>;
  graph?: GraphState;
  dirty?: boolean;
  activity?: CanvasActivity;
};
export class CampusTabs {
  private tabs: WorkspaceTabs;
  private cache = new Map<string, TabState>();
  private started = false;
  private role: CampusRole;
  private data!: CampusData;
  private active!: TabState;

  constructor(
    private user: SessionUser,
    private state: UI,
    private main: HTMLElement,
    private camera: Camera,
    private drafts: Map<string, Draft>,
    private boards: Boards,
    private draftFor: (id: string, a?: string) => void,
    private render: (fit?: boolean) => void,
    private notify: (text: string) => void,
  ) {
    this.role = user.role as CampusRole;
    this.tabs = new WorkspaceTabs(user);
  }
  get scoped() {
    return this.tabs.current.startsWith('space:');
  }
  get graph() {
    return (this.active.graph ??= { nodes: [], list: false });
  }
  get choosing() {
    return this.tabs.current === 'choose';
  }
  get strip() {
    const items = this.tabs.order.map((id) => ({
      id,
      status: this.cache.get(id)?.activity?.label,
      label: describe(id, this.cache.get(id)!.target, this.data),
    }));
    return { active: this.tabs.current, items };
  }
  private track(entry: TabState, active: boolean) {
    const { page, space, assignment } = entry.target;
    if (page !== 'studio' || !space || !assignment) return;
    const runs =
      this.data.items
        .find((s) => s.id === space)
        ?.runs.filter((r) => r.assignmentId === assignment && r.studentId === this.user.userId) ??
      [];
    entry.activity ??= new CanvasActivity();
    entry.activity.update(runs, active);
  }
  update(data: CampusData) {
    this.data = data;
    const old = this.tabs.current;
    const previousCount = this.tabs.order.filter((id) => id !== 'home').length;
    this.tabs.reconcile((id) => {
      const target = resolve(id, data, this.role);
      if (!target) return false;
      if (!this.cache.has(id)) this.cache.set(id, { target });
      return true;
    });
    this.cache.set('home', this.cache.get('home') ?? { target: { page: 'home' } });
    for (const id of this.cache.keys()) if (!this.tabs.order.includes(id)) this.release(id);
    for (const [id, entry] of this.cache) this.track(entry, id === this.tabs.current);
    const removed = previousCount > this.tabs.order.length - 1;
    if (!this.started || old !== this.tabs.current) {
      const first = this.started
        ? this.tabs.current
        : this.state.page === 'invites'
          ? 'invites'
          : this.tabs.current;
      this.started = true;
      this.select(first, 'replace', false);
      if (removed) this.notify(COPY.workspace.unavailable);
      return;
    }
    const s = data.items.find((s) => s.id === this.state.activeSpaceId);
    this.draftFor(s?.id ?? data.items[0]?.id ?? '', this.state.asgn);
    this.render();
    if (removed) this.notify(COPY.workspace.unavailable);
  }
  private remember() {
    if (!this.active) return;
    this.active.view = viewOf(this.state);
    this.active.top = this.main.scrollTop;
    if (this.state.page === 'studio' && !this.choosing) this.active.camera = this.camera.snapshot();
  }
  private restore(entry: TabState) {
    const t = entry.target;
    const s =
      t.space ??
      this.data.items.find((s) => s.id === this.state.activeSpaceId)?.id ??
      this.data.items[0]?.id ??
      '';
    this.draftFor(
      s,
      t.assignment ?? (s === this.state.activeSpaceId ? this.state.asgn : undefined),
    );
    const fresh = initialUI();
    fresh.section = t.section ?? 'overview';
    fresh.reviewAssignment = fresh.monitor = t.section ? (t.assignment ?? '') : '';
    fresh.task = t.task ?? '';
    if (t.page === 'ledger' && t.space) fresh.filterSpace = t.space;
    Object.assign(this.state, entry.view ?? viewOf(fresh), { page: t.page });
  }
  private select(id: string, mode: 'push' | 'history' | 'replace', save = true, explicit?: Target) {
    const base = resolve(id, this.data, this.role);
    if (!base) return;
    if (save) this.remember();
    const entry: TabState = this.cache.get(id) ?? { target: base };
    if (explicit) {
      entry.target = explicit;
      entry.view = undefined;
      entry.top = 0;
    }
    this.cache.set(id, entry);
    this.active = entry;
    this.track(entry, true);
    this.tabs.activate(id, mode);
    this.restore(entry);
    if (entry.camera) this.camera.restore(entry.camera);
    this.render(entry.target.page === 'studio' && !entry.camera);
    this.main.scrollTop = entry.top ?? 0;
    this.main.focus({ preventScroll: true });
  }
  private openStudio(k?: string, a?: string) {
    if (!k)
      return this.select(this.tabs.recent.find((x) => x.startsWith('studio:')) ?? 'choose', 'push');
    const s = this.data.items.find((s) => s.id === k)!;
    const task = a ? s.assignments.find((t) => t.id === a && t.isOpen) : current(s);
    if (a && !task) {
      this.select('choose', 'push');
      this.notify(COPY.workspace.unavailable);
      return;
    }
    const id = canvasId(k, task?.id ?? '');
    if (this.choosing) {
      this.tabs.close('choose');
      this.cache.delete('choose');
    }
    this.select(id, 'push');
  }
  go(page: Page, k?: string, a?: string, section?: string) {
    if (k && !this.data.items.some((s) => s.id === k)) return;
    if (k) this.state.recent = recent(this.user, this.data.items, k);
    if (page === 'studio') return this.openStudio(k, a);
    if (page === 'task') return this.select('task:' + a, 'push');
    if (k && page !== 'wallet') {
      const id = 'space:' + k;
      const target = { page, space: k, assignment: a === 'pending' ? undefined : a, section };
      this.select(id, 'push', true, section ? target : undefined);
      if (a === 'pending') {
        this.state.filter = 'PENDING';
        this.render();
      }
      if (a) this.main.querySelector('.asgn-card.selected')?.scrollIntoView({ block: 'nearest' });
      return;
    }
    this.select(page, 'push', true, k ? { page, space: k } : undefined);
  }
  changeSpace(space: string) {
    const page = this.state.page;
    if (page === 'studio') return this.go('studio', space);
    if (this.scoped) return this.go(page, space, undefined, this.state.section);
    this.active.target.space = space;
    this.draftFor(space);
    this.render();
  }
  mark() {
    if (
      !this.choosing &&
      this.state.page === 'studio' &&
      (this.role !== 'STUDENT' || !this.state.asgn)
    )
      this.active.dirty = true;
  }
  pending(id: string) {
    const entry = this.cache.get(id);
    const t = entry?.target;
    if (!t || t.page !== 'studio') return false;
    const status = this.boards.status(t.space ?? '', t.assignment ?? '');
    return !!(entry?.dirty || status?.pending || status?.invalid || status?.writing);
  }
  get unsaved() {
    return this.tabs.order.some((id) => this.pending(id));
  }
  private release(id: string) {
    this.cache.delete(id);
    if (id.startsWith('studio:')) {
      this.drafts.delete(id.slice(7));
      this.boards.release(id.slice(7));
    }
  }
  async action(action: string, id: string) {
    if (!this.tabs.order.includes(id)) return;
    if (action === 'historyTab') return this.select(id, 'history');
    if (action === 'activateTab') return this.select(id, 'push');
    if (id === 'home') return;
    if (this.pending(id)) {
      const t = this.cache.get(id)!.target;
      if (this.role === 'STUDENT' && t.assignment) {
        await this.boards.flush();
        if (this.pending(id)) {
          this.select(id, 'push');
          return;
        }
      } else if (!window.confirm(COPY.workspace.discard)) return;
    }
    const active = id === this.tabs.current;
    this.tabs.close(id);
    if (active) this.select(this.tabs.current, 'replace', false);
    this.release(id);
    if (!active) this.render();
  }
  history(state: unknown) {
    return this.tabs.historyTarget(state);
  }
}
