import { COPY } from '@campus-ai/shared';
import { createPortal } from 'react-dom';

export function StudioLinks({ host }: { host: HTMLElement }) {
  const main = host.closest('main');
  const links = main?.querySelector('#studio-links');
  if (!links) return null;
  const tools = main?.querySelector('.studio-toolbar>[role="group"]')?.getAttribute('aria-label');
  const targets = [
    ['.studio-toolbar', tools ?? COPY.campus.tabs.canvas],
    ['.inspector-panel', COPY.campus.inspector],
    ['.monitor', COPY.campus.preview],
    ['.studio-bottom', COPY.campus.workHistory],
  ] as const;
  function jump(selector: string) {
    const target = main?.querySelector<HTMLElement>(selector);
    if (!target) return;
    const drawer = target.closest('details');
    if (drawer) drawer.open = true;
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'start' });
  }
  return createPortal(
    <nav aria-label={COPY.campus.studio}>
      {targets.map(([selector, label]) => (
        <button key={selector} type="button" onClick={() => jump(selector)}>
          {label}
        </button>
      ))}
    </nav>,
    links,
  );
}
