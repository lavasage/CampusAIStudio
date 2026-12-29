export const INVITE_STORAGE_KEY = 'campus_pending_invite_v1';

const SAFE_INVITE_RE = /^[A-Za-z0-9._~-]{1,128}$/;

function sanitizeInviteCode(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  return SAFE_INVITE_RE.test(trimmed) ? trimmed : null;
}

export function extractInviteCode(source?: { search: string; hash: string }): string | null {
  const search = source?.search ?? (typeof location !== 'undefined' ? location.search : '');
  const hash = source?.hash ?? (typeof location !== 'undefined' ? location.hash : '');

  const fromSearch = sanitizeInviteCode(new URLSearchParams(search).get('invite'));
  if (fromSearch) return fromSearch;

  const trimmedHash = hash.replace(/^#/, '');
  if (!trimmedHash) return null;

  const queryIndex = trimmedHash.indexOf('?');
  const hashQuery = queryIndex >= 0 ? trimmedHash.slice(queryIndex + 1) : trimmedHash;
  const fromHash = sanitizeInviteCode(new URLSearchParams(hashQuery).get('invite'));
  if (fromHash) return fromHash;

  const match = /(?:^|[/?&#])invite=([^&#]+)/.exec(trimmedHash);
  if (match?.[1]) {
    try {
      return sanitizeInviteCode(decodeURIComponent(match[1]));
    } catch {
      return sanitizeInviteCode(match[1]);
    }
  }
  return null;
}

export function getPendingInvite(): string | null {
  try {
    return sanitizeInviteCode(sessionStorage.getItem(INVITE_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function savePendingInvite(code: string): string | null {
  const clean = sanitizeInviteCode(code);
  if (!clean) return null;
  try {
    sessionStorage.setItem(INVITE_STORAGE_KEY, clean);
  } catch {
    /* private browsing */
  }
  return clean;
}

export function captureInviteFromLocation(source?: {
  search: string;
  hash: string;
}): string | null {
  const found = extractInviteCode(source);
  if (found) return savePendingInvite(found);
  return getPendingInvite();
}

export function clearPendingInvite(): void {
  try {
    sessionStorage.removeItem(INVITE_STORAGE_KEY);
  } catch {
    /* private browsing */
  }
}
