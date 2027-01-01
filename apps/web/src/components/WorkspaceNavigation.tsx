import { useLayoutEffect, useRef } from 'react';
import { COPY } from '@campus-ai/shared';
import { menuLabels, type CampusRole, type Page } from '../adapters/prototype-views.js';
import '../pages/workspace-tabs.css';
const labels = COPY.workspace;
export function activeMenu(page: Page) {
  if (page === 'detail') return 'spaces';
  if (page === 'task') return 'tasks';
  return page;
}
const creator = ['home', 'studio', 'gallery'] as const;
export const globalPages = {
  TEACHER: creator,
  STUDENT: creator,
  TA: ['home', 'spaces', 'reviews'],
  SCHOOL_ADMIN: ['home', 'spaces', 'wallet', 'accounts'],
} as const;
export function WorkspaceNavigation({
  page,
  role,
  scoped,
}: {
  page: Page;
  role: CampusRole;
  scoped: boolean;
}) {
  const active = primary(page, role, scoped);
  return (
    <div id="campus-pages" className="campus-pages">
      {globalPages[role].map((item) => (
        <button
          type="button"
          key={item}
          data-a="nav"
          data-v={item}
          aria-current={active === item ? 'page' : undefined}
        >
          {item === 'reviews' || (item === 'spaces' && role === 'TA')
            ? menuLabels[item]
            : labels[item]}
        </button>
      ))}
    </div>
  );
}
function primary(page: Page, role: CampusRole, scoped: boolean) {
  if (role === 'TA') return scoped || page === 'members' ? 'spaces' : activeMenu(page);
  if (role === 'SCHOOL_ADMIN') {
    if (
      ['accounts', 'brand', 'handover', 'claims'].includes(page) ||
      (page === 'members' && !scoped)
    )
      return 'accounts';
    if (page === 'wallet' || (page === 'ledger' && !scoped)) return 'wallet';
    return page === 'home' ? 'home' : 'spaces';
  }
  if (['gallery', 'reviews'].includes(page) && !scoped) return 'gallery';
  if (['studio', 'tasks', 'task'].includes(page)) return 'studio';
  return 'home';
}
export type TabItem = { id: string; label: string; status?: string };
export function TabStrip({
  items,
  active,
  choose,
  close,
}: {
  items: TabItem[];
  active: string;
  choose?: (id: string) => void;
  close?: (id: string) => void;
}) {
  const strip = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const current = strip.current?.querySelector<HTMLElement>('[aria-current]');
    current?.parentElement?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [active]);
  return (
    <nav ref={strip} className="workspace-tabs" aria-label={labels.tabs}>
      {items.map(({ id, label, status }) => (
        <div key={id} className="workspace-tab">
          <button
            type="button"
            data-a="activateTab"
            data-v={id}
            title={label}
            onClick={() => choose?.(id)}
            aria-current={id === active ? 'page' : undefined}
          >
            {label}
          </button>
          {status && (
            <span role="status" className="canvas-activity">
              {status}
            </span>
          )}
          {id !== 'home' && (
            <button
              type="button"
              data-a="closeTab"
              data-v={id}
              aria-label={labels.close + ' · ' + label}
              onClick={() => close?.(id)}
            >
              ×
            </button>
          )}
        </div>
      ))}
    </nav>
  );
}
