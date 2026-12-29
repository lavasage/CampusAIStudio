import type { SpaceType } from '@campus-ai/shared';
import { ApiError } from '../auth-edu/session.js';

export function requirePoints(value: number, allowZero = false) {
  if (!Number.isSafeInteger(value) || value < (allowZero ? 0 : 1) || value > 2_147_483_647)
    throw new ApiError(400, 'INVALID_POINTS');
}

type WalletView = { availablePoints: bigint; personalLimitPoints: bigint; settledPoints: bigint };
export function personalAvailable(
  space: { type: SpaceType },
  member: { wallet: WalletView | null; adminFrozenPoints: bigint; taskFrozenPoints: bigint },
) {
  const { wallet } = member;
  if (space.type === 'COURSE') return wallet?.availablePoints ?? 0n;
  return (
    (wallet?.personalLimitPoints ?? 0n) -
    (wallet?.settledPoints ?? 0n) -
    member.adminFrozenPoints -
    member.taskFrozenPoints
  );
}
export function sharedAvailable(space: {
  budgetPoints: bigint;
  settledPoints: bigint;
  frozenPoints: bigint;
}) {
  return space.budgetPoints - space.settledPoints - space.frozenPoints;
}
