import { adminCard, type Candidate } from './admin.js';
import { COPY } from '@campus-ai/shared';
import type { SessionUser } from '@campus-ai/shared';
import type { presentation, UI } from '../../adapters/prototype-views.js';
import type { CampusData } from '../../adapters/campus-data.js';
import { mediaKind } from '../../adapters/delivery-media.js';
import { verifySession } from '../ia/chrome.js';
import './review.css';
export type View = ReturnType<typeof presentation>;
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', label = '') {
  const item = document.createElement(tag);
  item.className = cls;
  item.textContent = label;
  return item;
}
export function button(label: string, click: () => void, cls = 'ghost small') {
  const b = el('button', cls, label);
  b.type = 'button';
  b.onclick = click;
  return b;
}
export function fit(panel: HTMLElement) {
  const toggle = button('Fit', () => {
    toggle.textContent = panel.classList.toggle('fill') ? 'Fill' : 'Fit';
  });
  toggle.setAttribute('aria-label', 'Fit / Fill');
  return toggle;
}
async function read<T>(path: string, signal: AbortSignal): Promise<T> {
  const r = await fetch('/api/v1/showcase/' + path, { signal, cache: 'no-store' });
  if (!r.ok) throw Error(COPY.screening.loadFailure);
  return r.json() as Promise<T>;
}
export function publishing(root: HTMLElement, user: SessionUser, signal: AbortSignal) {
  let ids = new Set<string>(),
    version = 0;
  function sync() {
    root.querySelectorAll<HTMLElement>('[data-publish]').forEach((b) => {
      const published = ids.has(b.dataset.publish!);
      b.textContent = published ? COPY.screening.withdraw : COPY.screening.publish;
      b.setAttribute('aria-pressed', String(published));
    });
  }
  async function update(b: HTMLButtonElement, submissionId: string, assetId: string) {
    b.disabled = true;
    try {
      await verifySession(user, signal);
      const remove = ids.has(submissionId);
      const response = await fetch(
        '/api/v1/showcase' + (remove ? '/' + encodeURIComponent(submissionId) : ''),
        {
          method: remove ? 'DELETE' : 'POST',
          signal,
          headers: {
            'X-Expected-User': encodeURIComponent(user.userId),
            ...(remove ? {} : { 'Content-Type': 'application/json' }),
          },
          body: remove ? undefined : JSON.stringify({ submissionId, assetId }),
        },
      );
      if (!response.ok) throw Error();
      version++;
      if (remove) ids.delete(submissionId);
      else ids.add(submissionId);
      sync();
    } catch {
      b.textContent = COPY.screening.retry;
    } finally {
      b.disabled = false;
    }
  }
  function control(id: string, asset: string) {
    const b = button(
      ids.has(id) ? COPY.screening.withdraw : COPY.screening.publish,
      () => void update(b, id, asset),
    );
    b.dataset.publish = id;
    return b;
  }
  function refresh() {
    const check = ++version;
    void read<string[]>('published', signal)
      .then((list) => {
        if (check === version) {
          ids = new Set(list);
          sync();
        }
      })
      .catch(() => {
        if (!signal.aborted)
          root.querySelectorAll<HTMLButtonElement>('[data-publish]').forEach((b) => {
            b.disabled = true;
            b.textContent = COPY.screening.unavailable;
          });
      });
  }
  return { refresh, control };
}
export type Publisher = ReturnType<typeof publishing>;
export function representative(view: View, id: string) {
  const task = view.works.find((w) => w.id === id)?.task;
  return view.records
    .find((r) => r.id === task)
    ?.nodes.flatMap((n) => n.assets)
    .filter((a) => ['image', 'video'].includes(mediaKind(a) ?? ''))
    .at(-1);
}
function select(label: string, items: Map<string, string>) {
  const picker = el('select');
  picker.setAttribute('aria-label', label);
  picker.add(new Option(label, ''));
  items.forEach((name, id) => picker.add(new Option(name, id)));
  return picker;
}
export function wall(
  main: HTMLElement,
  view: View,
  data: CampusData,
  user: SessionUser,
  ui: UI,
  pub: Publisher,
  signal: AbortSignal,
) {
  const panel = main.querySelector<HTMLElement>('.review-focus');
  if (!panel) return;
  const controls = panel.querySelector<HTMLElement>('.filters')!;
  const original = controls.querySelector('select')!;
  original.parentElement!.hidden = true;
  const items =
    ui.section === 'review' ? data.items.filter((s) => s.id === ui.activeSpaceId) : data.items;
  const spaces = select(COPY.screening.spaces, new Map(items.map((s) => [s.id, s.name])));
  const tasks = select(
    items.every((s) => s.type === 'PROJECT')
      ? COPY.screening.allStages
      : COPY.screening.assignments,
    new Map(items.flatMap((s) => s.assignments.map((a) => [a.id, a.title] as const))),
  );
  const search = el('input');
  search.type = 'search';
  search.placeholder = COPY.screening.search;
  const tabs = el('div', 'ia-tabs wall-status');
  controls.replaceChildren(original.parentElement!, spaces, tasks, search, fit(panel));
  controls.before(tabs);
  const grid = panel.querySelector('.review-matrix');
  if (user.role === 'SCHOOL_ADMIN') {
    const box = el('div', 'review-matrix');
    controls.nextElementSibling?.remove();
    controls.after(box);
    void read<Candidate[]>('candidates', signal)
      .then((rows) => {
        for (const row of rows) {
          const s = items.find((s) => s.id === row.spaceId);
          if (s)
            box.append(
              adminCard(
                row,
                s.name,
                s.assignments.find((a) => a.id === row.assignmentId)?.title ?? '',
                pub,
              ),
            );
        }
        if (!box.childElementCount) box.textContent = COPY.screening.empty;
        filters(panel, ui, tabs, spaces, tasks, search);
      })
      .catch(() => {
        box.textContent = COPY.screening.loadFailure;
      });
  } else {
    grid
      ?.querySelectorAll<HTMLElement>('.review-card')
      .forEach((card) => decorate(card, view, data, user, pub));
    filters(panel, ui, tabs, spaces, tasks, search);
  }
  if (['TEACHER', 'SCHOOL_ADMIN'].includes(user.role)) pub.refresh();
}
function decorate(
  card: HTMLElement,
  view: View,
  data: CampusData,
  user: SessionUser,
  pub: Publisher,
) {
  const id = card.querySelector<HTMLElement>('[data-a=work]')?.dataset.v;
  const w = view.works.find((w) => w.id === id);
  if (!w) return;
  const space = data.items.find((s) => s.id === w.space);
  const sub = space?.submissions.find((item) => item.id === id);
  const status = sub?.review?.comment.startsWith(COPY.screening.returnPrefix)
    ? 'RETURNED'
    : w.statusCode;
  Object.assign(card.dataset, {
    space: w.space,
    task: w.assignmentId,
    status,
    author: card.querySelector('.review-body span')?.textContent ?? '',
  });
  const asset = representative(view, w.id);
  if (user.role === 'TEACHER' && space?.canManage && asset)
    card.querySelector('.review-foot')?.append(pub.control(w.id, asset.id));
  const labels: Record<string, string> = {
    RETURNED: COPY.screening.returned,
    REVIEWED: COPY.screening.reviewed,
    PENDING: COPY.screening.pending,
  };
  card.querySelector('.media-tags span')!.textContent = labels[status]!;

  addVideo(card, asset);
}
function addVideo(card: HTMLElement, asset: ReturnType<typeof representative>) {
  if (asset && mediaKind(asset) === 'video' && !card.querySelector('.review-thumb img')) {
    const video = el('video');
    video.src = '/api/v1/assets/' + encodeURIComponent(asset.id) + '/content?preview=1';
    video.preload = 'metadata';
    video.muted = true;
    card.querySelector('.review-thumb')?.prepend(video);
  }
}
function filters(
  panel: HTMLElement,
  ui: UI,
  tabs: HTMLElement,
  spaces: HTMLSelectElement,
  tasks: HTMLSelectElement,
  search: HTMLInputElement,
) {
  const cards = [...panel.querySelectorAll<HTMLElement>('.review-card')];
  spaces.value = ui.wallSpace;
  tasks.value = ui.wallTask;
  search.value = ui.wallSearch;
  function apply() {
    ui.wallSpace = spaces.value;
    ui.wallTask = tasks.value;
    ui.wallSearch = search.value;
    const shown = cards.filter(
      ({ dataset: d }) =>
        (!spaces.value || spaces.value === d.space) &&
        (!tasks.value || tasks.value === d.task) &&
        d.author?.toLowerCase().includes(search.value.toLowerCase().trim()),
    );
    const statuses = [
      ['PENDING', COPY.screening.pending],
      ['REVIEWED', COPY.screening.reviewed],
      ['RETURNED', COPY.screening.returned],
      ['all', COPY.screening.all],
    ] as const;
    tabs.replaceChildren(
      ...statuses.map(([key, label]) => {
        const count = shown.filter((c) => key === 'all' || c.dataset.status === key).length;
        return button(
          label + ' ' + count,
          () => {
            ui.filter = key;
            apply();
          },
          ui.filter === key ? 'selected' : 'plain',
        );
      }),
    );
    for (const card of cards)
      card.hidden =
        !shown.includes(card) || (ui.filter !== 'all' && card.dataset.status !== ui.filter);
  }
  spaces.onchange = tasks.onchange = search.oninput = apply;
  apply();
}
