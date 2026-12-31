import type { UI } from './spaces.js';
import type { Page } from '../../adapters/prototype-views.js';
export function handleSection(
  state: UI,
  action: string,
  value: string,
  go: (page: Page, id?: string, task?: string) => void,
  render: () => void,
) {
  if (action === 'openStudio') {
    go('studio', value);
    return true;
  }
  if (action === 'space') {
    state.section = 'overview';
    state.monitor = state.reviewAssignment = '';
    go('detail', value);
    return true;
  }
  if (action === 'section') {
    const [section = 'overview', id, task = ''] = value.split('|');
    state.section = section;
    if (section === 'ledger') {
      go('ledger', id);
      return true;
    }
    state.monitor = state.reviewAssignment = task === 'pending' ? '' : task;
    go(
      section === 'review' ? 'reviews' : section === 'members' ? 'members' : 'detail',
      id,
      task === 'pending' ? task : undefined,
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
