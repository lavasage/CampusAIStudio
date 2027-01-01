import { COPY } from '@campus-ai/shared';
import type { UI } from '../../adapters/prototype-views.js';
function input(id: string, value: string, label: string, type = 'date') {
  const el = document.createElement('input'),
    wrap = document.createElement('label');
  wrap.className = 'field';
  el.type = type;
  el.id = id;
  el.value = value;
  wrap.append(label, el);
  return wrap;
}
export function bindLedger(main: HTMLElement, ui: UI) {
  const filters = main.querySelector<HTMLElement>('.ledger-filters');
  if (!filters) return;
  const sort = main.querySelector<HTMLSelectElement>('#ledgerSort');
  if (!filters.querySelector('#ledgerFrom')) {
    if (ui.section === 'ledger') filters.querySelector('#filterSpace')?.closest('label')?.remove();
    filters.prepend(
      input('ledgerFrom', ui.ledgerFrom, COPY.screening.start),
      input('ledgerUntil', ui.ledgerUntil, COPY.screening.end),
    );
    const more = document.createElement('details'),
      summary = document.createElement('summary');
    summary.textContent = COPY.screening.more;
    more.append(summary, input('ledgerTask', ui.ledgerTask, COPY.screening.task, 'text'));
    more.open = !!ui.ledgerTask;
    filters.append(more);
    const label = filters.querySelector('#filterEvent')?.closest('label');
    if (label?.firstChild?.nodeType === Node.TEXT_NODE)
      label.firstChild.textContent = COPY.screening.type;
  }
  if (!sort) return;
  const cell = main.querySelector('#ledgerResults th:nth-child(5)');
  if (cell) {
    sort.closest('label')?.remove();
    sort.setAttribute('aria-label', COPY.screening.sort);
    cell.append(sort);
  }
}
