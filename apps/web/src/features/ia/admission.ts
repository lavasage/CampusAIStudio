import { fetchIdentityClaims, fetchSpaceAdmission } from '../../admission-actions.js';
import { loadCampus, type CampusData } from '../../adapters/campus-data.js';
import type { SessionUser } from '@campus-ai/shared';
export type Pending = { pendingCount?: number };
function pending(rows?: { status: string }[]): Pending {
  return rows ? { pendingCount: rows.filter((r) => r.status === 'PENDING').length } : {};
}
export async function withAdmission(
  user: SessionUser,
  signal: AbortSignal,
  term: string,
  cachedLedger?: CampusData['ledger'],
) {
  const data: CampusData = await loadCampus(user, signal, term, cachedLedger);
  if (!(user.role === 'TEACHER' || user.role === 'SCHOOL_ADMIN')) return data;
  const [claims, items] = await Promise.all([
    fetchIdentityClaims(signal).catch(() => undefined),
    Promise.all(
      data.items.map(async (space) => {
        if (user.role !== 'TEACHER' || !space.canManage) return space;
        const admission = await fetchSpaceAdmission(space.id, signal).catch(() => undefined);
        return { ...space, admissionRoster: admission?.roster, ...pending(admission?.requests) };
      }),
    ),
  ]);
  return { ...data, items, ...pending(claims) };
}
