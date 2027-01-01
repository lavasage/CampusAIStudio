import type { SessionUser } from '@campus-ai/shared';
import { cachedDraft, type DraftState, type Pending } from '../state/studioBoardMachine.js';

function removeCached(key: string) {
  try {
    sessionStorage.removeItem(key);
  } catch {
    return;
  }
}

export function draftCache(user: SessionUser) {
  const prefix = 'studio:private:v1:' + JSON.stringify([user.tenantId, user.userId]) + ':';
  const keyFor = (space: string, task: string) => prefix + JSON.stringify([space, task]);
  // Restore only private fields and the last observed base. A cached revision
  // never authorizes a write. The server must first confirm access and version.
  function restore(apply: (space: string, task: string, state: DraftState) => void) {
    if (user.role !== 'STUDENT') return;
    try {
      for (let i = 0; i < sessionStorage.length; i++) {
        const key = sessionStorage.key(i);
        if (!key?.startsWith(prefix)) continue;
        try {
          const cached = cachedDraft(key.slice(prefix.length), sessionStorage.getItem(key));
          if (cached) apply(cached.space, cached.task, cached.state);
        } catch {
          continue;
        }
      }
    } catch {
      return;
    }
  }

  function persist(key: string, pending: Pending | undefined) {
    try {
      if (pending) sessionStorage.setItem(key, JSON.stringify(pending));
      else sessionStorage.removeItem(key);
      return true;
    } catch {
      removeCached(key);
      return false;
    }
  }
  return { keyFor, restore, persist };
}
