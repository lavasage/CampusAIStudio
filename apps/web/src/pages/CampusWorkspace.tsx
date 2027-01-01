import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { COPY, formatCopy, type SessionUser } from '@campus-ai/shared';
import { css } from 'virtual:campus-prototype';
import { sanitizePublicIdentifier, type StudentIdentityView } from '../adapters/auth-contracts.js';
import { mountWorkspace, type WorkspacePortalHosts } from '../adapters/workspace.js';
import { AppealsPanel } from '../components/AppealsPanel.js';
import { AccountSecurityPanel } from '../components/AccountSecurityPanel.js';
import { IdentityClaimsPanel } from '../components/IdentityClaimsPanel.js';
import { StudentInvitesPanel } from '../components/StudentInvitesPanel.js';
import { TeacherAdmissionPanel } from '../components/TeacherAdmissionPanel.js';
import { TeamsPanel } from '../components/TeamsPanel.js';
import { getPendingInvite } from '../invite-context.js';
import type { BrandConfig } from '../brand.js';
import { BrandLockup } from '../components/BrandLockup.js';
import { StudioShell } from '../features/studio/StudioShell.js';
import './workspace.css';
import './libtv-studio.css';
import './student-gate.css';
import { WorkspaceNavigation, TabStrip } from '../components/WorkspaceNavigation.js';
import './campus-layout.css';
import './studio-layout.css';
import './workspace-polish.css';
import './panes.css';
import './bfa-glass.css';

const gateCopy = COPY.campus.studentGate;

export function CampusWorkspace({
  user,
  brand,
  studentIdentity = null,
  onLogout,
  onExpired,
  onTheme,
}: {
  user: SessionUser;
  brand: BrandConfig;
  studentIdentity?: StudentIdentityView | null;
  onLogout: () => Promise<void>;
  onExpired: () => void;
  onTheme: () => void;
}) {
  const root = useRef<HTMLDivElement>(null),
    callbacks = useRef({ logout: onLogout, expired: onExpired, theme: onTheme });
  const [hosts, setHosts] = useState<WorkspacePortalHosts | null>(null);
  callbacks.current = { logout: onLogout, expired: onExpired, theme: onTheme };
  useEffect(
    () =>
      mountWorkspace(root.current!, user, {
        logout: () => callbacks.current.logout(),
        expired: () => callbacks.current.expired(),
        theme: () => callbacks.current.theme(),
        onPortalHosts: setHosts,
      }),
    [user],
  );
  const pendingInvite = user.role === 'STUDENT' ? getPendingInvite() : null;
  const displayStudentNumber =
    sanitizePublicIdentifier(studentIdentity?.studentNumber) ||
    sanitizePublicIdentifier(user.account) ||
    COPY.campus.absent;
  const activeSpace = hosts?.space ?? null;
  const teamMembers = getTeamMembers(activeSpace);
  return (
    <>
      <style>{css}</style>
      <div className="campus-workspace" ref={root} />
      <WorkspaceChrome hosts={hosts} brand={brand} tenant={user.tenantName} />
      {hosts?.appeals &&
        createPortal(
          <details className="appeals-drawer">
            <summary>{COPY.campus.appeals.title}</summary>
            <AppealsPanel
              user={user}
              spaces={hosts.spaces}
              onExpired={() => callbacks.current.expired()}
            />
          </details>,
          hosts.appeals,
        )}
      {hosts?.account &&
        user.role === 'STUDENT' &&
        createPortal(
          <div className="student-account-view">
            {pendingInvite && (
              <div className="sec-banner info" role="status">
                <strong>{gateCopy.pendingInviteTitle}</strong>
                <span>{formatCopy(gateCopy.pendingInviteCode, { code: pendingInvite })}</span>
                <div className="panel-actions">
                  <button type="button" className="sec-primary" onClick={() => hosts.goInvites()}>
                    {COPY.campus.invitesNav}
                  </button>
                </div>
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
                  <dd>{displayStudentNumber}</dd>
                </div>
                <div>
                  <dt>{gateCopy.nameLabel}</dt>
                  <dd>{studentIdentity?.name || user.displayName}</dd>
                </div>
              </dl>
            </section>
            <AccountSecurityPanel onSessionRevoked={() => callbacks.current.expired()} />
          </div>,
          hosts.account,
        )}
      {hosts?.claims &&
        (user.role === 'SCHOOL_ADMIN' || user.role === 'TEACHER') &&
        createPortal(
          <IdentityClaimsPanel
            role={user.role}
            onExpired={() => callbacks.current.expired()}
            onWorkspaceRefresh={() => hosts.refresh()}
          />,
          hosts.claims,
        )}
      {hosts?.invites &&
        user.role === 'STUDENT' &&
        createPortal(
          <StudentInvitesPanel
            onExpired={() => callbacks.current.expired()}
            onWorkspaceRefresh={() => hosts.refresh()}
          />,
          hosts.invites,
        )}
      {hosts?.admission &&
        user.role === 'TEACHER' &&
        activeSpace &&
        activeSpace.canManage &&
        createPortal(
          <TeacherAdmissionPanel
            spaceId={activeSpace.id}
            spaceType={activeSpace.type}
            spaceStatus={activeSpace.status}
            onExpired={() => callbacks.current.expired()}
            onWorkspaceRefresh={() => hosts.refresh()}
          />,
          hosts.admission,
        )}
      {hosts?.teams &&
        activeSpace &&
        ((user.role === 'TEACHER' && activeSpace.canManage) || user.role === 'STUDENT') &&
        createPortal(
          <TeamsPanel
            spaceId={activeSpace.id}
            spaceStatus={activeSpace.status}
            user={user}
            canManage={activeSpace.canManage === true}
            members={teamMembers}
            onExpired={() => callbacks.current.expired()}
            onWorkspaceRefresh={() => hosts.refresh()}
          />,
          hosts.teams,
        )}
    </>
  );
}

function getTeamMembers(activeSpace: WorkspacePortalHosts['space']) {
  return (activeSpace?.view.members ?? []).map((m) => ({
    userId: m.userId,
    displayName: m.displayName,
    studentNumber: m.studentNumber,
    status: m.status,
  }));
}
function WorkspaceChrome({
  hosts,
  tenant,
  brand,
}: {
  hosts: WorkspacePortalHosts | null;
  tenant: string;
  brand: BrandConfig;
}) {
  const logo = { logoUrl: brand.logoUrl, alt: brand.schoolName || tenant };
  const activeSpace = hosts?.space;
  return (
    <>
      {hosts && createPortal(<WorkspaceNavigation {...hosts.navigation} />, hosts.navigation.host)}
      {hosts && createPortal(<TabStrip {...hosts.tabs} />, hosts.tabs.host)}
      {hosts?.mark &&
        createPortal(<BrandLockup {...logo} className="brand-custom-logo" />, hosts.mark)}
      {hosts?.preview &&
        createPortal(<BrandLockup {...logo} className="brand-preview-logo" />, hosts.preview)}
      {hosts?.studio && activeSpace && (
        <StudioShell
          key={activeSpace.id + ':' + hosts.studio.task}
          {...hosts.studio}
          space={activeSpace}
        />
      )}
    </>
  );
}
