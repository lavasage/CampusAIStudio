import type { SessionUser } from '@campus-ai/shared';

export function portalRoute(path: string, user: SessionUser | null) {
  const operations = user?.role === 'PLATFORM_OPS';
  if (path === '/ops/login')
    return operations ? ({ redirect: '/ops' } as const) : ({ page: 'ops-login' } as const);
  if (path.replace(/\/$/, '') === '/ops')
    return operations ? ({ page: 'ops' } as const) : ({ redirect: '/ops/login' } as const);
  if (operations) return { redirect: '/ops' } as const;
  return { page: user ? 'campus' : 'login' } as const;
}
