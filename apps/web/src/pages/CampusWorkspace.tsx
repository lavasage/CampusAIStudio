import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { COPY, formatCopy, type SessionUser } from '@campus-ai/shared';
import { css } from 'virtual:campus-prototype';
import type { StudentIdentityView } from '../adapters/auth-contracts.js';
import { mountWorkspace } from '../adapters/workspace.js';
import { AccountSecurityPanel } from '../components/AccountSecurityPanel.js';
import { getPendingInvite } from '../invite-context.js';
import './workspace.css';
import './student-gate.css';

const gateCopy = COPY.campus.studentGate;

export function CampusWorkspace({
  user,
  studentIdentity = null,
  onLogout,
  onExpired,
  onTheme,
}: {
  user: SessionUser;
  studentIdentity?: StudentIdentityView | null;
  onLogout: () => void;
  onExpired: () => void;
  onTheme: () => void;
}) {
  const root = useRef<HTMLDivElement>(null),
    callbacks = useRef({ logout: onLogout, expired: onExpired, theme: onTheme });
  const [accountHost, setAccountHost] = useState<HTMLElement | null>(null);
  callbacks.current = { logout: onLogout, expired: onExpired, theme: onTheme };
  useEffect(
    () =>
      mountWorkspace(root.current!, user, {
        logout: () => callbacks.current.logout(),
        expired: () => callbacks.current.expired(),
        theme: () => callbacks.current.theme(),
        onAccountHost: setAccountHost,
      }),
    [user],
  );
  const pendingInvite = user.role === 'STUDENT' ? getPendingInvite() : null;
  return (
    <>
      <style>{css}</style>
      <div className="campus-workspace" ref={root} />
      {accountHost &&
        user.role === 'STUDENT' &&
        createPortal(
          <div className="student-account-view">
            {pendingInvite && (
              <div className="sec-banner info" role="status">
                <strong>{gateCopy.pendingInviteTitle}</strong>
                <span>{formatCopy(gateCopy.pendingInviteCode, { code: pendingInvite })}</span>
                <small>{gateCopy.pendingInviteHint}</small>
              </div>
            )}
            <section className="sec-card">
              <div className="gate-card-head">
                <div>
                  <h3>{gateCopy.tabIdentity}</h3>
                  <p className="sec-muted">
                    {gateCopy.statusDescriptions[studentIdentity?.status ?? 'VERIFIED']}
                  </p>
                </div>
                <span className="sec-pill good">
                  {gateCopy.statuses[studentIdentity?.status ?? 'VERIFIED']}
                </span>
              </div>
              <dl className="gate-summary">
                <div>
                  <dt>{gateCopy.studentNumberLabel}</dt>
                  <dd>{studentIdentity?.studentNumber || user.account}</dd>
                </div>
                <div>
                  <dt>{gateCopy.nameLabel}</dt>
                  <dd>{studentIdentity?.name || user.displayName}</dd>
                </div>
              </dl>
            </section>
            <AccountSecurityPanel onSessionRevoked={() => callbacks.current.expired()} />
          </div>,
          accountHost,
        )}
    </>
  );
}
