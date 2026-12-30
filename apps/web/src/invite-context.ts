export const INVITE_STORAGE_KEY = 'campus_pending_invite_v1';

let inMemory: string | null = null;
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
    return sanitizeInviteCode(sessionStorage.getItem(INVITE_STORAGE_KEY)) ?? inMemory;
  } catch {
    return inMemory;
  }
}

export function savePendingInvite(code: string): string | null {
  const clean = sanitizeInviteCode(code);
  if (!clean) return null;
  try {
    sessionStorage.setItem(INVITE_STORAGE_KEY, clean);
    inMemory = null;
  } catch {
    inMemory = clean;
  }
  return clean;
}

export function captureInviteFromLocation(source?: {
  search: string;
  hash: string;
}): string | null {
  const found = extractInviteCode(source);
  if (found) {
    const saved = savePendingInvite(found);
    // A refresh after acceptance must not capture the same credential again.
    if (!source && !inMemory && typeof location !== 'undefined') removeInviteFromAddress();
    return saved;
  }
  return getPendingInvite();
}

function removeInviteFromAddress() {
  try {
    const url = new URL(location.href);
    url.searchParams.delete('invite');
    if (extractInviteCode({ search: '', hash: url.hash })) url.hash = '';
    history.replaceState(history.state, '', url);
  } catch {
    /* Environments without a writable browser history keep the original URL. */
    return;
  }
}
export function clearPendingInvite(): void {
  inMemory = null;
  if (typeof location !== 'undefined' && extractInviteCode()) removeInviteFromAddress();
  try {
    sessionStorage.removeItem(INVITE_STORAGE_KEY);
  } catch {
    /* private browsing */
    return;
  }
}
