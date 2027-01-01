import type { UI } from './spaces.js';
import type { Page } from '../../adapters/prototype-views.js';
export function handleSection(
  state: UI,
  action: string,
  value: string,
  go: (page: Page, id?: string, task?: string, section?: string) => void,
  render: () => void,
) {
  if (action === 'openStudio') {
    go('studio', value, value === state.activeSpaceId ? state.asgn : undefined);
    return true;
  }
  if (action === 'space') {
    go('detail', value);
    return true;
  }
  if (action === 'section') {
    const [section = 'overview', id, task = ''] = value.split('|');

    if (section === 'ledger') {
      go('ledger', id, undefined, section);
      return true;
    }

    go(
      section === 'review' ? 'reviews' : section === 'members' ? 'members' : 'detail',
      id,
      task || undefined,
      section,
    );
    return true;
  }
  if (action === 'progressFilter') state.progressFilter = value;
  else if (action === 'layout') state.layout = value;
  else if (action === 'kind') state.filter = value;
  else return false;
  render();
  return true;
}
