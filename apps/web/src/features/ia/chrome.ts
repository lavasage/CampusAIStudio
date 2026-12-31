import { COPY } from '@campus-ai/shared';
import type { SessionUser } from '@campus-ai/shared';
import type { Space } from '../../adapters/campus-data.js';
import { menuLabels, type Page } from '../../adapters/prototype-views.js';

import { restoreSession } from '../../session.js';
import { RequestError } from '../../adapters/http.js';
export async function verifySession(user: SessionUser, signal: AbortSignal) {
  const session = await restoreSession(signal);
  if (signal.aborted || session.phase === 'unavailable')
    throw new RequestError(503, 'REQUEST_FAILED');
  if (
    session.phase === 'authenticated' &&
    session.user.userId === user.userId &&
    session.user.tenantId === user.tenantId &&
    session.user.role === user.role
  )
    return;
  location.reload();
  throw new RequestError(401, 'SESSION_REQUIRED');
}
export function recent(user: SessionUser, spaces: Space[], visit?: string) {
  const key = 'cas:recent:' + user.tenantId + ':' + user.userId;
  const defaults = spaces
    .filter((s) => s.status === 'ACTIVE')
    .slice(0, 3)
    .map((s) => s.id);
  let ids = defaults;
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (Array.isArray(saved))
      ids = saved.filter((id): id is string => spaces.some((s) => s.id === id));
  } catch {
    ids = defaults;
  }
  const list = [
    ...new Set([
      ...(visit && spaces.some((s) => s.id === visit) ? [visit] : []),
      ...ids,
      ...defaults,
    ]),
  ].slice(0, Math.max(3, Math.min(5, ids.length + (visit ? 1 : 0))));
  if (visit)
    try {
      localStorage.setItem(key, JSON.stringify(list));
    } catch {
      return list;
    }
  return list;
}

export function chrome(root: HTMLElement, user: SessionUser, signal: AbortSignal) {
  const identity = root.querySelector<HTMLElement>('#identity')!;
  const menu = document.createElement('details');
  menu.className = 'personal';
  const summary = document.createElement('summary');
  summary.setAttribute('aria-label', COPY.campus.ia.personal);
  identity.before(menu);
  summary.append(identity, ' ▾');
  const panel = document.createElement('div');
  menu.append(summary, panel);
  panel.append(root.querySelector('#themeBtn')!);
  const pages: Page[] =
    user.role === 'STUDENT'
      ? ['invites', 'account', 'reviews', 'tasks', 'ledger']
      : user.role === 'TEACHER'
        ? ['claims', 'tasks', 'ledger']
        : user.role === 'SCHOOL_ADMIN'
          ? ['members']
          : [];
  for (const page of pages) {
    const button = document.createElement('button');
    button.dataset.a = 'nav';
    button.dataset.v = page;
    button.textContent = page === 'reviews' ? COPY.campus.ia.feedback : menuLabels[page];
    panel.append(button);
  }
  panel.append(root.querySelector('[data-a="logout"]')!);
  document.addEventListener(
    'click',
    (e) => {
      if (!summary.contains(e.target as Node)) menu.open = false;
    },
    { signal },
  );
  root.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape' && menu.open) {
        menu.open = false;
        summary.focus();
      }
    },
    { signal },
  );
  const collapse = document.createElement('button');
  collapse.className = 'helpbtn collapse-side';
  collapse.textContent = '☰';
  collapse.setAttribute('aria-label', COPY.campus.ia.collapse);
  collapse.setAttribute('aria-expanded', 'true');
  collapse.onclick = () =>
    collapse.setAttribute('aria-expanded', String(!root.classList.toggle('compact-side')));
  root.querySelector('.brand-wrap')!.append(collapse);
}
export function lockSubmit(dialog: HTMLDialogElement, label: string) {
  const button = dialog.open
    ? dialog.querySelector<HTMLButtonElement>('#workspace-form button[type="submit"]')
    : null;
  const previous = button?.textContent;
  if (button) {
    button.disabled = true;
    button.textContent = label;
  }
  return () => {
    if (button?.isConnected) {
      button.disabled = false;
      button.textContent = previous ?? '';
    }
  };
}
