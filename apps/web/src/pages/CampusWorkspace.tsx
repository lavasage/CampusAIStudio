import { useEffect, useRef } from 'react';
import type { SessionUser } from '@campus-ai/shared';
import { css } from 'virtual:campus-prototype';
import { mountWorkspace } from '../adapters/workspace.js';
import './workspace.css';

export function CampusWorkspace({
  user,
  onLogout,
  onExpired,
  onTheme,
}: {
  user: SessionUser;
  onLogout: () => void;
  onExpired: () => void;
  onTheme: () => void;
}) {
  const root = useRef<HTMLDivElement>(null),
    callbacks = useRef({ logout: onLogout, expired: onExpired, theme: onTheme });
  callbacks.current = { logout: onLogout, expired: onExpired, theme: onTheme };
  useEffect(
    () =>
      mountWorkspace(root.current!, user, {
        logout: () => callbacks.current.logout(),
        expired: () => callbacks.current.expired(),
        theme: () => callbacks.current.theme(),
      }),
    [user],
  );
  return (
    <>
      <style>{css}</style>
      <div className="campus-workspace" ref={root} />
    </>
  );
}
