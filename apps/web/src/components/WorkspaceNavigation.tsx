import { type RefObject, useLayoutEffect, useRef, useState } from 'react';
import { COPY } from '@campus-ai/shared';
import { menuLabels, type CampusRole, type Page } from '../adapters/prototype-views.js';

const icons = {
  home: 'M3 3h7v8H3z M14 3h7v5h-7z M3 15h7v6H3z M14 12h7v9h-7z',
  spaces: 'M3 6a2 2 0 0 1 2-2h5l3 3h8v13H3z M3 10h18',
  members:
    'M14 20v-2a5 5 0 0 0-5-5H7a5 5 0 0 0-5 5v2 M11 7a3 3 0 1 1-6 0 3 3 0 0 1 6 0 M16 4q6 3 0 6 M17 13q5 1 5 7',
  claims: 'M3 4h18v16H3z M6 9h5 M6 14h3 M13 13l2 2 4-5',
  accounts: 'M15 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M3 21a8 8 0 0 1 12-7 M16 18h6 M19 15v6',
  wallet: 'M3 7l15-4v4 M3 7h18v13H3z M21 11h-6v5h6',
  handover: 'M3 7h17l-4-4 M21 17H4l4 4',
  ledger: 'M4 3h16v18l-4-2-4 2-4-2-4 2z M8 8h8 M8 13h5',
  brand: 'M4 4h16v7H4z M16 11v4h-4v6',
  reviews: 'M3 5h18v14H3z M9 9l6 3-6 3z',
  studio: 'M4 6h16v13H4z M4 11h16 M10 6l-3 5 M16 6l-3 5',
  tasks: 'M9 5H4v16h16V5h-5 M9 3h6v4H9z M8 14l3 3 5-6',
  gallery: 'M3 4h18v16H3z M3 17l6-6 5 5 3-3 4 4 M15 8h1',
  invites: 'M3 5h18v14H3z M3 6l9 7 9-7',
  account: 'M12 2l8 4v6q0 6-8 10-8-4-8-10V6z M9 12l2 2 4-5',
};
const breaks: Record<CampusRole, string[]> = {
  STUDENT: [],
  TEACHER: [],
  TA: [],
  SCHOOL_ADMIN: ['wallet', 'members', 'brand'],
};

export function activeMenu(page: Page) {
  if (page === 'detail') return 'spaces';
  if (page === 'task') return 'tasks';
  return page;
}

export const globalPages = {
  TEACHER: ['home', 'spaces', 'reviews'],
  TA: ['home', 'spaces', 'reviews'],
  STUDENT: ['home', 'spaces', 'gallery'],
  SCHOOL_ADMIN: ['home', 'spaces', 'accounts', 'claims', 'wallet', 'ledger', 'handover', 'brand'],
} as const;
function Recent({ items }: { items: { id: string; name: string }[] }) {
  return items.length ? (
    <div className="recent-links">
      <small>{COPY.campus.ia.recent}</small>
      {items.map((s) => (
        <button key={s.id} data-a="space" data-v={s.id} title={s.name}>
          {s.name}
        </button>
      ))}
    </div>
  ) : null;
}
export function WorkspaceNavigation({
  page,
  role,
  host,
  recent,
  scoped,
}: {
  page: Page;
  role: CampusRole;
  host: HTMLElement;
  recent: { id: string; name: string }[];
  scoped: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const active =
    scoped || page === 'members'
      ? 'spaces'
      : role === 'STUDENT' && page === 'reviews'
        ? 'gallery'
        : activeMenu(page);
  const list = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const items = globalPages[role];
  useLayoutEffect(() => setExpanded(false), [page]);
  useActivePage(list, active, expanded);
  function close() {
    setExpanded(false);
    toggle.current?.focus();
  }
  return (
    <>
      <div
        id="campus-pages"
        className="campus-pages"
        data-expanded={expanded}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && expanded) close();
        }}
        ref={list}
      >
        {items.map((item) => (
          <button
            key={item}
            type="button"
            data-a="nav"
            data-v={item}
            className={active === item ? 'on' : ''}
            aria-current={active === item ? 'page' : undefined}
            data-break={breaks[role].includes(item) || undefined}
            onClick={() => setExpanded(false)}
          >
            <Icon item={item} />
            <span>{menuLabels[item]}</span>
          </button>
        ))}
      </div>
      <Recent items={recent} />
      {items.length > 3 && (
        <button
          type="button"
          className="nav-toggle"
          ref={toggle}
          aria-controls="campus-pages"
          aria-expanded={expanded}
          aria-label={COPY.campus.all + (host.getAttribute('aria-label') ?? '')}
          onKeyDown={(event) => {
            if (event.key === 'Escape') close();
          }}
          onClick={() => setExpanded(!expanded)}
        >
          {COPY.campus.all}
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16">
            <path d="m3 6 5 5 5-5" fill="none" stroke="currentColor" strokeWidth="1.6" />
          </svg>
        </button>
      )}
    </>
  );
}

function useActivePage(list: RefObject<HTMLDivElement | null>, active: Page, expanded: boolean) {
  useLayoutEffect(() => {
    const strip = list.current;
    const current = strip?.querySelector<HTMLElement>('[aria-current]');
    if (!strip || !current || expanded) return;
    const reveal = () => {
      if (current.offsetLeft < strip.scrollLeft) strip.scrollLeft = current.offsetLeft;
      else if (current.offsetLeft + current.offsetWidth > strip.scrollLeft + strip.clientWidth)
        strip.scrollLeft = current.offsetLeft + current.offsetWidth - strip.clientWidth;
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [list, active, expanded]);
}

function Icon({ item }: { item: keyof typeof icons }) {
  return (
    <svg
      className="ico"
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={icons[item]} />
    </svg>
  );
}
