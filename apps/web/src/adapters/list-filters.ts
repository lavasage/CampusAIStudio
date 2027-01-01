import type { CampusData } from './campus-data.js';
import { sanitizePublicIdentifier } from './auth-contracts.js';
import type { LedgerQuery } from '@campus-ai/shared';
import type { UI } from './prototype-views.js';

export function ledgerFilters(ui: UI): LedgerQuery {
  const sortMap: Record<string, LedgerQuery['sort']> = {
    qty_asc: 'consumed_asc',
    qty_desc: 'consumed_desc',
    amount_asc: 'amount_asc',
    amount_desc: 'amount_desc',
    time_desc: 'time_desc',
  };
  return {
    ...(ui.filterSpace !== 'all' && { spaceId: ui.filterSpace }),
    ...(ui.filterActor !== 'all' && { actorId: ui.filterActor }),
    ...(ui.filterEvent !== 'all' && { eventType: ui.filterEvent }),
    ...(ui.ledgerFrom && { from: new Date(ui.ledgerFrom + 'T00:00:00+08:00').toISOString() }),
    ...(ui.ledgerUntil && {
      until: new Date(Date.parse(ui.ledgerUntil + 'T00:00:00+08:00') + 86400000).toISOString(),
    }),
    ...(ui.ledgerTask.trim() && { taskId: ui.ledgerTask.trim() }),
    ...(ui.query.trim() && { q: ui.query.trim() }),
    sort: sortMap[ui.ledgerSort],
  };
}

export function filteredAccounts(data: CampusData, ui: UI) {
  const query = ui.accountQuery.trim().toLowerCase();
  return data.accounts.filter((item) => {
    if (ui.accountRoleFilter !== 'all' && item.role !== ui.accountRoleFilter) return false;
    const isDisabled = item.status !== 'ACTIVE';
    if (ui.accountStatusFilter === 'ACTIVE' && isDisabled) return false;
    if (ui.accountStatusFilter === 'DISABLED' && !isDisabled) return false;
    if (
      query &&
      !(sanitizePublicIdentifier(item.account) + ' ' + item.displayName)
        .toLowerCase()
        .includes(query)
    ) {
      return false;
    }
    return true;
  });
}
