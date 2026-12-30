import {
  COPY,
  formatCopy,
  MODEL_CATALOG,
  CreateSpaceSchema,
  IdResultSchema,
  ExitResultSchema,
  RosterResultSchema,
  InterventionSchema,
  MemberChangeSchema,
  AllocationSchema,
  ReserveAllocationSchema,
  SupplementSchema,
  GradeSubmissionSchema,
  SharedAssetsSchema,
  RunAcceptedSchema,
  RunViewSchema,
  BudgetControlSchema,
  ReasonSchema,
  HandoverSchema,
  type SessionUser,
} from '@campus-ai/shared';
import { shell } from 'virtual:campus-prototype';
import { api, errorText, RequestError, segment } from './http.js';
import {
  formatPoints,
  assetUrl,
  assignmentOpen,
  c,
  createDraft,
  escapeHtml as esc,
  generationIntent,
  IntentKeys,
  loadCampus,
  modules,
  terminal,
  type CampusData,
  type Draft,
  type Space,
} from './campus-data.js';
import {
  AddAssistantSchema,
  CreateAccountSchema,
  CreateSemesterSchema,
  ExtendedPublishAssignmentSchema,
  MutationAckSchema,
  RenameSpaceSchema,
  SetSpaceGroupSchema,
  UpdateAccountStatusSchema,
  UpdateAssignmentSchema,
  buildLimitsObject,
  formatDueAt,
  fromDatetimeLocalValue,
  isPastDue,
  toDatetimeLocalValue,
} from './contracts.js';
import {
  nextVersion,
  buildNextSemesterPolicy,
  formatAssignmentLimitBadges,
  formatPolicyStagesText,
  type PolicyModelFormRow,
} from './policy.js';
import { validateRosterCsv } from './roster.js';
import { sanitizePublicIdentifier } from './auth-contracts.js';
import {
  getPendingInvite,
  extractInviteCode,
  captureInviteFromLocation,
} from '../invite-context.js';
import {
  BRAND_CHANGE_EVENT,
  BUILTIN_CAMPUS_BG_URL,
  BUILTIN_SCHOOL_LOGO_URL,
  MAX_BG_DATA_LENGTH,
  MAX_LOGO_DATA_LENGTH,
  applyBrandVisuals,
  loadBrandConfig,
  resetBrandConfig,
  resolveBrandTitle,
  saveBrandConfig,
  type BrandAccentPreset,
  type BrandThemeMode,
} from '../brand.js';
import { boardContent, studioDrafts, teachingSnapshots } from './studio-board.js';
import { canvasControls } from './canvas.js';
import {
  initialUI,
  ledgerFilters,
  media,
  mediaKind,
  menuLabels,
  menus,
  presentation,
  spacePath,
  type Page,
} from './prototype-views.js';

export interface WorkspacePortalHosts {
  account: HTMLElement | null;
  claims: HTMLElement | null;
  invites: HTMLElement | null;
  admission: HTMLElement | null;
  teams: HTMLElement | null;
  appeals: HTMLElement | null;
  spaces: Space[];
  space: Space | null;
  refresh: () => void;
  goInvites: () => void;
}

type Callbacks = {
  logout: () => Promise<void>;
  expired: () => void;
  theme: () => void;
  onPortalHosts?: (hosts: WorkspacePortalHosts | null) => void;
};
export function mountWorkspace(root: HTMLElement, user: SessionUser, callbacks: Callbacks) {
  if (user.role === 'PLATFORM_OPS') throw Error('CAMPUS_REQUIRED');
  const role = user.role,
    controller = new AbortController(),
    { signal } = controller;
  const abort = () => controller.abort();
  root.innerHTML = shell;
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => root.querySelector<T>('#' + id)!;
  const dialog = $<HTMLDialogElement>('dlg'),
    main = $('main');
  dialog.addEventListener(
    'close',
    () => {
      if (!dialog.open)
        dialog.querySelectorAll<HTMLMediaElement>('audio, video').forEach((item) => item.pause());
    },
    { signal },
  );
  const state = initialUI(),
    keys = new IntentKeys(),
    drafts = new Map<string, Draft>(),
    canvas = canvasControls(root, signal);
  if (role === 'STUDENT' && getPendingInvite()) {
    state.page = 'invites';
  }
  let data: CampusData,
    view: ReturnType<typeof presentation>,
    busy = false,
    pendingPage: { action: 'nav' | 'space' | 'logout'; value: string } | undefined,
    refreshVersion = 0,
    term = '';
  if (role === 'STUDENT')
    window.addEventListener(
      'hashchange',
      () => {
        if (!extractInviteCode() || !captureInviteFromLocation()) return;
        if (view) go('invites');
        else state.page = 'invites';
      },
      { signal },
    );
  const polls = new Map<string, ReturnType<typeof setTimeout>>();
  const pausedPolls = new Set<string>();
  let formAction: (() => Promise<void>) | undefined;
  // In-memory only: keep private feedback with this signed-in workspace.
  type ReviewEdit = { version: number; score: string; comment: string; recommended: boolean };
  const reviewEdits = new Map<string, ReviewEdit>();
  let checkReview: (() => void) | undefined;
  let rosterImportSpace: Space | undefined;
  const contextKey = () => JSON.stringify([state.k, state.asgn]);
  const val = (id: string) => $<HTMLInputElement>(id)?.value ?? '';
  const checked = (id: string) => $<HTMLInputElement>(id)?.checked ?? false;
  const button = (label: string, a: string) =>
    '<button class="btn" type="button" data-a="' + a + '">' + esc(label) + '</button>';
  const retryCard = () =>
    '<section class="card load-error"><h2>' +
    esc(c.loadFailedTitle) +
    '</h2><p class="muted">' +
    esc(c.loadFailedBody) +
    '</p><div class="actions">' +
    button(c.retryLoad, 'refresh') +
    '</div></section>';
  const message = (s: string, err = false) => {
    if (signal.aborted) return;
    const node = dialog.open ? ($('form-status') ?? $('toast')) : $('toast');
    node.textContent = s;
    node.dataset.tone = err ? 'error' : 'ok';
    node.setAttribute('role', err ? 'alert' : 'status');
  };
  function failure(error: unknown) {
    if (signal.aborted) return;
    if (
      error instanceof RequestError &&
      (error.status === 401 || error.code === 'ACCOUNT_DISABLED')
    ) {
      callbacks.expired();
      return;
    }
    const entry = boards.status(state.k, state.asgn);
    if (
      !dialog.open &&
      $('draft-notice') &&
      (entry?.error === error ||
        (entry?.conflict && error instanceof RequestError && error.code === 'DRAFT_CHANGED'))
    ) {
      // The editor already displays the error next to the recovery action.
      $('toast').textContent = '';
      return;
    }
    if (error instanceof Error && error.message === 'INVALID_POLICY_THRESHOLDS') {
      message(c.policyThresholdOrder, true);
      return;
    }
    if (error instanceof Error && error.message === 'INVALID_POLICY_STAGES') {
      message(c.policyStagesInvalid, true);
      return;
    }
    if (error instanceof Error && Object.hasOwn(COPY.errors.api, error.message)) {
      message(COPY.errors.api[error.message as keyof typeof COPY.errors.api], true);
      return;
    }
    message(errorText(error), true);
  }
  $('identity').textContent = [
    ...new Set(
      [user.displayName, sanitizePublicIdentifier(user.account), COPY.roles[role]].filter(Boolean),
    ),
  ].join(' · ');
  $('tenant').textContent = '';
  $('tenant').hidden = true;
  function syncBrandChrome() {
    const brand = loadBrandConfig();
    const schoolTitle = brand.schoolName || user.tenantName;
    const productTitle = brand.productName || COPY.brand.product;
    root.querySelector('.brand-text strong')!.textContent = schoolTitle;
    root.querySelector('.brand-text span')!.textContent = productTitle;
    const mark = root.querySelector<HTMLElement>('.brand-mark');
    if (mark) {
      if (brand.logoUrl) {
        mark.classList.add('custom');
        mark.innerHTML =
          '<img class="brand-custom-logo" src="' +
          esc(brand.logoUrl) +
          '" alt="' +
          esc(schoolTitle) +
          '">';
      } else {
        mark.classList.remove('custom');
        mark.innerHTML = '<i></i><i></i><i></i>';
      }
    }
    applyBrandVisuals(brand);
    document.title = resolveBrandTitle(brand);
  }
  syncBrandChrome();
  window.addEventListener(BRAND_CHANGE_EVENT, syncBrandChrome, { signal });
  root.querySelector('[data-a="logout"]')!.textContent = COPY.login.session.logout;
  const gatewayBadge = document.createElement('span');
  gatewayBadge.id = 'gateway-mode';
  gatewayBadge.className = 'gateway-pill';
  gatewayBadge.hidden = true;
  const refreshButton = document.createElement('button');
  refreshButton.className = 'helpbtn';
  refreshButton.dataset.a = 'refresh';
  refreshButton.textContent = c.refresh;
  $('identity').before(gatewayBadge, refreshButton);
  function themeLabel() {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    $('themeBtn').querySelector('span')!.textContent = COPY.theme[next].label;
    $('themeBtn').setAttribute('aria-label', COPY.theme[next].switchLabel);
  }
  const themeObserver = new MutationObserver(themeLabel);
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
  });
  themeLabel();
  const boards = studioDrafts(signal, user, failure, showDraftNotice);
  function showDraftNotice() {
    const notice = $('draft-notice');
    if (!notice || signal.aborted) return;
    const e = boards.status(state.k, state.asgn);
    const share = root.querySelector<HTMLButtonElement>('[data-a="shareBoard"]');
    if (share) share.disabled = !boards.canShare(state.k, state.asgn);
    const labels = c.boards;
    let html = '';
    if (e?.conflict) {
      const remote = e.conflict;
      const d = remote.content;
      const preview = [
        d.draft,
        ...d.shots,
        d.styleRef,
        d.camera,
        d.ratio,
        d.narration,
        d.soundtrack,
        d.imgModel,
        d.imgResolution,
        d.vidModel,
        d.vidResolution,
        d.vidDuration,
        d.audModel,
      ]
        .filter(Boolean)
        .join('\n');
      html =
        esc(COPY.errors.api.DRAFT_CHANGED) +
        '<details><summary>' +
        esc(formatCopy(labels.remote, { version: remote.version })) +
        '</summary>' +
        esc(preview) +
        '</details>' +
        button(labels.keepLocal, 'keepLocal') +
        button(labels.keepRemote, 'keepRemote');
    } else if (e?.error) {
      const read = e.version === undefined;
      const denied = e.error instanceof RequestError && e.error.status === 403;
      html =
        esc(denied ? errorText(e.error) : read ? labels.readFailed : labels.saveError) +
        button(read ? labels.retryRead : labels.retrySave, 'retryDraft');
    } else if (e?.volatile && e.pending) html = esc(labels.volatile);
    notice.hidden = !html;
    notice.dataset.tone = e?.conflict || e?.error ? 'error' : 'info';
    notice.setAttribute('role', notice.dataset.tone === 'error' ? 'alert' : 'status');
    notice.innerHTML = html;
  }
  function queueBoard() {
    if (role === 'STUDENT' && state.page === 'studio' && state.asgn && view?.assignment?.isOpen) {
      if ($('toast').textContent === c.boards.saved) $('toast').textContent = '';
      boards.queue(state.k, state.asgn, state);
    }
  }
  function draftFor(k: string, assignmentId?: string) {
    const space = data.items.find((s) => s.id === k),
      a =
        space?.assignments.find((a) => a.id === assignmentId && a.isOpen) ??
        space?.assignments.find((a) => a.isOpen);
    if (k === state.k && (a?.id ?? '') === state.asgn) return;
    const prior = createDraft();
    for (const key of Object.keys(prior) as (keyof Draft)[])
      Object.assign(prior, { [key]: state[key] });
    if (state.k) drafts.set(contextKey(), prior);
    state.k = k;
    state.asgn = a?.id ?? '';
    Object.assign(state, drafts.get(contextKey()) ?? createDraft(a, space?.policy));
  }
  function render(fit = false) {
    if (signal.aborted || !data) return;
    view = presentation(user, state, data);
    const icons = {
      home: 'home',
      spaces: 'space',
      members: 'people',
      claims: 'people',
      accounts: 'people',
      wallet: 'wallet',
      handover: 'people',
      ledger: 'ledger',
      brand: 'gallery',
      reviews: 'gallery',
      studio: 'studio',
      tasks: 'task',
      gallery: 'gallery',
      invites: 'task',
      account: 'lock',
    };
    $('nav').innerHTML = menus[role]
      .map(
        (p) =>
          '<button data-a="nav" data-v="' +
          p +
          '" ' +
          (p === state.page ||
          (p === 'spaces' && state.page === 'detail') ||
          (p === 'tasks' && state.page === 'task')
            ? 'class="on" aria-current="page"'
            : '') +
          '>' +
          view.v.ic(icons[p]) +
          '<span>' +
          esc(menuLabels[p]) +
          '</span></button>',
      )
      .join('');
    root.querySelector('.term')!.textContent =
      data.budget?.termCode ?? data.terms.find((t) => t.id === data.semesterId)?.termCode ?? '';
    if (data.health?.aiGatewayProvider) {
      const mock = data.health.aiGatewayProvider === 'mock';
      gatewayBadge.hidden = false;
      gatewayBadge.className = 'gateway-pill ' + (mock ? 'mock' : 'live');
      gatewayBadge.textContent = mock ? c.gatewayModeMock : c.gatewayModeLive;
      const hint = mock
        ? c.gatewayModeMockHint
        : formatCopy(c.gatewayModeLiveHint, { provider: data.health.aiGatewayProvider });
      gatewayBadge.title = hint;
      gatewayBadge.setAttribute('aria-label', hint);
    } else {
      gatewayBadge.hidden = true;
    }
    main.dataset.page = state.page;
    main.innerHTML = view.page();
    for (const entry of main.querySelectorAll<HTMLButtonElement>('[data-a="openStudio"]')) {
      entry.disabled =
        data.items.find((space) => space.id === entry.dataset.v)?.status === 'ARCHIVED';
    }
    // Membership exit is a student self-service operation; the prototype's
    // per-member teacher shortcut has no corresponding authority.
    main.querySelectorAll('[data-a="exit"]').forEach((el) => el.remove());
    if (state.page === 'members' && view.s) {
      const currentSpace = view.s;
      const groupByUser = new Map(currentSpace.groups.map((item) => [item.userId, item.groupName]));
      const membersList = currentSpace.view.members ?? [];
      for (const rowEl of main.querySelectorAll<HTMLElement>('.member-row')) {
        const capBtn = rowEl.querySelector<HTMLElement>('[data-a="editCap"]');
        const codeText = rowEl.querySelector<HTMLElement>('.member-id .spacecode')?.textContent;
        const memberRecord =
          (capBtn?.dataset.v
            ? membersList.find((m) => m.userId === capBtn.dataset.v)
            : undefined) ?? membersList.find((m) => (m.studentNumber ?? c.absent) === codeText);
        if (!memberRecord) continue;
        const groupName = groupByUser.get(memberRecord.userId);
        if (groupName) {
          const smallEl = rowEl.querySelector<HTMLElement>('.member-id small');
          if (smallEl) {
            smallEl.insertAdjacentHTML(
              'beforeend',
              ' <span class="pill neutral member-group-tag">' +
                esc(c.groupTag + ' · ' + groupName) +
                '</span>',
            );
          }
        }
        if (role === 'TEACHER' && currentSpace.canManage && memberRecord.status === 'ACTIVE') {
          const actionBox = rowEl.querySelector<HTMLElement>('.actions');
          if (actionBox) {
            if (!currentSpace.groupsUnavailable) {
              actionBox.insertAdjacentHTML(
                'beforeend',
                view.v.btn(c.setGroup, 'assignGroup', memberRecord.userId, 'ghost small'),
              );
            }
            actionBox.insertAdjacentHTML(
              'beforeend',
              view.v.btn(
                c.removeMember,
                'removeMember',
                memberRecord.userId,
                'textbtn small danger-text',
              ),
            );
          }
        }
      }
    }
    if (user.role === 'STUDENT' && state.page === 'detail' && view.s?.status === 'ACTIVE')
      main.insertAdjacentHTML('beforeend', view.v.btn(c.exit, 'leave', '', 'ghost small'));
    const appeals =
      state.page === 'ledger' && (role === 'STUDENT' || role === 'SCHOOL_ADMIN')
        ? document.createElement('div')
        : null;
    if (appeals) {
      appeals.id = 'billing-appeals';
      main.prepend(appeals);
    }
    callbacks.onPortalHosts?.({
      appeals,
      spaces: data.items,
      account:
        state.page === 'account' ? root.querySelector<HTMLElement>('#student-account-host') : null,
      claims:
        state.page === 'claims' ? root.querySelector<HTMLElement>('#identity-claims-host') : null,
      invites:
        state.page === 'invites' ? root.querySelector<HTMLElement>('#student-invites-host') : null,
      admission:
        state.page === 'detail' || state.page === 'members'
          ? root.querySelector<HTMLElement>('#space-admission-host')
          : null,
      teams: state.page === 'detail' ? root.querySelector<HTMLElement>('#space-teams-host') : null,
      space: view.s ?? null,
      refresh: () => void dispatch(() => refresh()),
      goInvites: () => {
        if (role === 'STUDENT') go('invites');
      },
    });
    if (state.page === 'studio') {
      const narration = $<HTMLTextAreaElement>('narration');
      if (narration) narration.maxLength = 2000;
      if (role === 'STUDENT' && view.assignment?.isOpen && view.s?.status === 'ACTIVE') {
        const key = contextKey(),
          space = state.k,
          task = state.asgn;
        boards.load(space, task, (content) => {
          if (signal.aborted) return;
          const target = key === contextKey() ? state : drafts.get(key);
          if (target) {
            const current = data.items.find((item) => item.id === space);
            const defaults = createDraft(
              current?.assignments.find((a) => a.id === task),
              current?.policy,
            );
            // Replace every persisted field, including absent optional fields in older boards.
            Object.assign(
              target,
              boardContent(defaults),
              { modelGroup: defaults.modelGroup, source: defaults.source },
              content,
            );
            if (current?.policy.gatewayRoutes && target.outputMode === 'all') {
              target.outputMode = target.imgModel ? 'img' : 'vid';
              target.referenceAssetId = '';
            }
            if (target.outputMode === 'img' || target.outputMode === 'vid')
              target.modelGroup = target.outputMode;
          }
          if (target === state && state.page === 'studio') render();
        });
        showDraftNotice();
      }
      if (fit) canvas.fit();
      else canvas.draw();
    }
    syncSelectors();
  }
  async function refresh(reviewWall = false) {
    const version = ++refreshVersion;
    const next = await loadCampus(user, signal, term, reviewWall);
    if (signal.aborted || version !== refreshVersion) return;
    // A delayed list cannot supersede an acknowledged grade. Only retain grades
    // for submissions still visible in this user's fresh, authorized response.
    if (role === 'TEACHER' && data) {
      const known = new Map(
        data.items.flatMap((s) => s.submissions.map((w) => [w.id, w] as const)),
      );
      for (const space of next.items)
        for (const work of space.submissions) {
          const prior = known.get(work.id);
          if (prior && (prior.reviewVersion ?? 0) > (work.reviewVersion ?? 0)) {
            work.reviewVersion = prior.reviewVersion;
            work.review = prior.review;
          }
        }
    }
    data = next;
    term = data.semesterId;
    // A review-only read omits policy and unrelated lists. Never use those
    // defaults to initialize an editor or redraw the page being left.
    if (reviewWall) return go('reviews');
    draftFor(
      data.items.some((s) => s.id === state.k) ? state.k : (data.items[0]?.id ?? ''),
      state.asgn,
    );
    render(true);
    // A student may already be previewing a completed step while the order is settling.
    // Refresh actions only, preserving the playing media and focus inside the dialog.
    const sharing = dialog.open ? dialog.querySelector<HTMLElement>('[data-sharing-for]') : null;
    if (sharing?.dataset.sharingFor) {
      const actions = sharingActions(sharing.dataset.sharingFor);
      if (!sharing.childElementCount || !actions) sharing.innerHTML = actions;
    }
    if (role === 'STUDENT')
      for (const space of data.items)
        for (const run of space.runs)
          if (!terminal(run.status) && !pausedPolls.has(run.id)) poll(run.id);
  }
  function resetGallery(selected = false) {
    state.galleryType = state.gallerySpace = state.galleryExpiry = 'all';
    state.gallerySelected = selected;
  }
  function go(page: Page, k?: string, a?: string) {
    dialog.close();
    if (k) draftFor(k, a);
    if (page === 'gallery') resetGallery();
    state.page = page;
    state.query = '';
    state.studentFilter = '';
    state.progressFilter = 'all';
    state.filter = 'all';
    state.filterEvent = state.filterActor = state.filterSpace = 'all';
    state.ledgerSort = 'time_desc';
    render(true);
    main.scrollTop = 0;
    main.focus({ preventScroll: true });
  }
  function modal(title: string, html: string, save?: () => Promise<void>) {
    rosterImportSpace = undefined;
    formAction = save;
    checkReview = undefined;
    $('dlgtitle').textContent = title;
    $('dlgbody').innerHTML =
      '<form id="workspace-form">' +
      html +
      '<p id="form-status" aria-live="polite"></p>' +
      (save ? '<button class="btn" type="submit">' + esc(c.save) + '</button>' : '') +
      '</form>';
    if (!dialog.open) dialog.showModal();
  }
  async function write(path: string, body?: unknown) {
    const result = await api(path, IdResultSchema, {
      body,
      post: true,
      key: keys.key(path, body),
      signal,
    });
    keys.confirmed(path, body);
    return result;
  }
  async function saved(path: string, body?: unknown, successText = c.saved) {
    await write(path, body);
    await refreshAfterWrite(successText);
  }
  async function refreshAfterWrite(successText: string) {
    try {
      await refresh();
      dialog.close();
      if (!signal.aborted) message(successText);
    } catch (error) {
      if (signal.aborted) return;
      dialog.close();
      main.innerHTML = retryCard();
      if (error instanceof RequestError && error.status === 401) failure(error);
      else message(c.savedRefreshFailed, true);
    }
  }
  const input = (id: string, label: string, type = 'text', initial = '', extra = '') =>
    view.v.field(label, view.v.inp(id, initial, type, 'required ' + extra));
  const textField = (id: string, label: string, value = '') =>
    view.v.field(
      label,
      '<textarea required id="' + id + '" maxlength="2000">' + esc(value) + '</textarea>',
    );
  const numberValue = (id: string) => (val(id).trim() === '' ? NaN : Number(val(id)));
  const options = (values: Record<string, string>) => Object.entries(values);
  function openCreate() {
    const { v } = view;
    modal(
      c.newSpace,
      input('spaceName', c.name) +
        v.field(
          c.kind,
          v.sel(
            'kind',
            [
              ['COURSE', c.course],
              ['PROJECT', c.project],
            ],
            'COURSE',
          ),
        ) +
        v.field(
          c.semester,
          v.sel(
            'semester',
            data.terms.map((t) => [t.id, t.termCode]),
            term,
          ),
        ),
      async () => {
        const body = CreateSpaceSchema.parse({
          name: val('spaceName'),
          type: val('kind'),
          semesterId: val('semester'),
        });
        const { id } = await write('/spaces', body);
        dialog.close();
        await refresh();
        go('detail', id);
        message(c.saved);
      },
    );
  }
  function openCreateSemester() {
    modal(
      c.newSemester,
      input(
        'termCode',
        c.termCode,
        'text',
        '',
        'maxlength="64" placeholder="' + esc(c.termCodePlaceholder) + '"',
      ) +
        input('regularPoints', c.regularPointsInput, 'number', '0', 'min="0" step="1"') +
        input('reservePoints', c.reservePointsInput, 'number', '0', 'min="0" step="1"'),
      async () => {
        const regularPoints = numberValue('regularPoints');
        const reservePoints = numberValue('reservePoints');
        if (
          !Number.isInteger(regularPoints) ||
          !Number.isInteger(reservePoints) ||
          regularPoints < 0 ||
          reservePoints < 0 ||
          regularPoints + reservePoints <= 0
        ) {
          message(c.semesterTotalPositive, true);
          return;
        }
        const body = CreateSemesterSchema.parse({
          termCode: val('termCode'),
          regularPoints,
          reservePoints,
        });
        const { id } = await write('/semesters', body);
        term = id;
        dialog.close();
        message(c.semesterCreated);
        await refresh();
      },
    );
  }
  function openRemoveMember(s: Space, userId: string) {
    const target = s.view.members?.find((m) => m.userId === userId);
    if (!target) return;
    modal(
      c.removeMember,
      view.v.row(target.displayName, target.studentNumber ?? c.absent) +
        '<p class="field-hint">' +
        esc(c.removeMemberHint) +
        '</p>' +
        textField('removeReason', c.reason),
      async () => {
        const path = spacePath(s) + '/members/' + segment(userId) + '/remove';
        const body = ReasonSchema.parse({ reason: val('removeReason') });
        const result = await api(path, ExitResultSchema, {
          body,
          post: true,
          key: keys.key(path, body),
          signal,
        });
        keys.confirmed(path, body);
        await refreshAfterWrite(
          result.status === 'PENDING_EXIT' ? c.memberPendingExit : c.memberRemoved,
        );
      },
    );
  }
  function openAssignGroup(s: Space, userId: string) {
    const target = s.view.members?.find((m) => m.userId === userId);
    if (!target) return;
    const currentGroup = s.groups.find((g) => g.userId === userId)?.groupName ?? '';
    modal(
      c.setGroup,
      view.v.row(target.displayName, target.studentNumber ?? c.absent) +
        '<div class="due-row">' +
        view.v.field(
          c.groupName,
          view.v.inp(
            'groupName',
            currentGroup,
            'text',
            'maxlength="64" placeholder="' + esc(c.groupPlaceholder) + '"',
          ),
        ) +
        view.v.btn(c.clearGroup, 'clearGroup', '', 'ghost small') +
        '</div>' +
        '<p class="field-hint">' +
        esc(c.groupNoSeparateWallet) +
        '</p>',
      async () => {
        const path = spacePath(s) + '/groups';
        const rawGroup = val('groupName').trim();
        const body = SetSpaceGroupSchema.parse({
          userId,
          groupName: rawGroup || null,
        });
        await api(path, MutationAckSchema, {
          body,
          post: true,
          key: keys.key(path, body),
          signal,
        });
        keys.confirmed(path, body);
        dialog.close();
        message(c.groupSaved);
        await refresh();
      },
    );
  }
  function stageDatalist(s: Space) {
    if (!s.policy.stages.length) return '';
    return (
      '<datalist id="policyStagesList">' +
      s.policy.stages.map((st) => '<option value="' + esc(st.name) + '"></option>').join('') +
      '</datalist>'
    );
  }
  function limitFieldsHtml(
    prefix: 'limit' | 'editLimit',
    initial?: Space['assignments'][number]['limits'],
  ) {
    const { v } = view;
    const openAttr =
      initial &&
      (initial.perRun != null ||
        initial.perDay != null ||
        initial.concurrent != null ||
        initial.maxSeconds != null ||
        (initial.resolutions && initial.resolutions.length > 0))
        ? ' open'
        : '';
    return (
      '<details class="limit-fieldset"' +
      openAttr +
      '><summary>' +
      esc(c.assignmentLimits) +
      '</summary><div class="form2">' +
      v.field(
        c.limitPerRun,
        v.inp(
          prefix + 'PerRun',
          initial?.perRun != null ? String(initial.perRun) : '',
          'number',
          'min="1" max="100" step="1"',
        ),
      ) +
      v.field(
        c.limitPerDay,
        v.inp(
          prefix + 'PerDay',
          initial?.perDay != null ? String(initial.perDay) : '',
          'number',
          'min="1" max="10000" step="1"',
        ),
      ) +
      v.field(
        c.limitConcurrent,
        v.sel(
          prefix + 'Concurrent',
          [
            ['', c.limitConcurrentAny],
            ['1', '1'],
            ['2', '2'],
          ],
          initial?.concurrent != null ? String(initial.concurrent) : '',
        ),
      ) +
      v.field(
        c.limitMaxSeconds,
        v.inp(
          prefix + 'MaxSeconds',
          initial?.maxSeconds != null ? String(initial.maxSeconds) : '',
          'number',
          'min="1" max="600" step="1"',
        ),
      ) +
      '</div>' +
      v.field(
        c.limitResolutions,
        v.inp(
          prefix + 'Resolutions',
          initial?.resolutions?.join(', ') ?? '',
          'text',
          'maxlength="200" placeholder="720p, 1080p"',
        ),
      ) +
      '</details>'
    );
  }
  function openAddAssistant(s: Space) {
    modal(
      c.addAssistant,
      input(
        'assistantAccount',
        c.assistantAccount,
        'text',
        '',
        'maxlength="128" placeholder="' + esc(c.assistantAccountPlaceholder) + '"',
      ),
      async () => {
        const body = AddAssistantSchema.parse({ account: val('assistantAccount') });
        await saved(spacePath(s) + '/assistants', body, c.assistantAdded);
      },
    );
  }
  function openRemoveAssistant(s: Space, userId: string) {
    const target = s.assistants.find((a) => a.id === userId);
    if (!target) return;
    modal(
      c.removeAssistant,
      view.v.row(target.displayName, target.account) + textField('removeAssistantReason', c.reason),
      async () => {
        const path = spacePath(s) + '/members/' + segment(userId) + '/remove';
        const body = ReasonSchema.parse({ reason: val('removeAssistantReason') });
        await api(path, ExitResultSchema, {
          body,
          post: true,
          key: keys.key(path, body),
          signal,
        });
        keys.confirmed(path, body);
        dialog.close();
        message(c.assistantRemoved);
        await refresh();
      },
    );
  }
  function openRejectSupplement(s: Space, requestId: string) {
    const target = s.supplements.find((m) => m.id === requestId);
    if (!target || target.status !== 'PENDING') return;
    modal(
      c.rejectSupplementTitle,
      view.v.row(target.evidence, formatPoints(target.requestedPoints) + ' ' + c.pay) +
        textField('rejectReason', c.rejectReasonLabel),
      async () => {
        const body = ReasonSchema.parse({ reason: val('rejectReason') });
        await saved(
          spacePath(s) + '/supplements/' + segment(requestId) + '/reject',
          body,
          c.supplementRejected,
        );
      },
    );
  }
  function openPolicyEditor() {
    const current = data.semesterPolicy;
    if (!current || !data.semesterId) return;
    const { v } = view;
    const modelMap = new Map(current.models.map((m) => [m.modelId, m]));
    const modelRowsHtml = MODEL_CATALOG.map((spec) => {
      const entry = modelMap.get(spec.id);
      const enabled = entry ? entry.enabled : true;
      const pts = entry?.unitPoints != null ? String(entry.unitPoints) : '';
      const res = entry?.resolutions?.join(', ') ?? '';
      const sec = entry?.maxSeconds != null ? String(entry.maxSeconds) : '';
      return (
        '<div class="policy-model-row" data-pol-model="' +
        esc(spec.id) +
        '"><label class="check-option"><input type="checkbox" data-pol-enabled ' +
        (enabled ? 'checked' : '') +
        '><strong>' +
        esc(spec.name) +
        '</strong></label><div class="policy-model-fields">' +
        v.field(
          c.policyModelPoints,
          '<input type="number" min="0" step="1" data-pol-points value="' +
            esc(pts) +
            '" placeholder="' +
            esc(String(spec.points)) +
            '">',
        ) +
        v.field(
          c.policyModelResolutions,
          '<input type="text" maxlength="160" data-pol-res value="' +
            esc(res) +
            '" placeholder="720p, 1080p">',
        ) +
        v.field(
          c.policyModelMaxSec,
          '<input type="number" min="1" max="600" step="1" data-pol-sec value="' +
            esc(sec) +
            '" placeholder="5">',
        ) +
        '</div></div>'
      );
    }).join('');
    modal(
      c.editSemesterPolicy,
      v.row(c.policyVersionFlow, 'v' + current.version + ' -> v' + nextVersion(current.version)) +
        '<div class="form3">' +
        input(
          'polWarn',
          c.policyWarningPct,
          'number',
          String(current.warningPercent),
          'min="1" max="98" step="1"',
        ) +
        input(
          'polCrit',
          c.policyCriticalPct,
          'number',
          String(current.criticalPercent),
          'min="2" max="99" step="1"',
        ) +
        input(
          'polStop',
          c.policyStopPct,
          'number',
          String(current.stopPercent),
          'min="3" max="100" step="1"',
        ) +
        '</div>' +
        '<details class="limit-fieldset" open><summary>' +
        esc(c.policyModelsSection) +
        '</summary><div class="policy-models-list">' +
        modelRowsHtml +
        '</div></details>' +
        '<details class="limit-fieldset"' +
        (current.stages.length ? ' open' : '') +
        '><summary>' +
        esc(c.policyStagesSection) +
        '</summary>' +
        v.field(
          c.policyStagesLabel,
          '<textarea id="polStages" rows="4" maxlength="4000" placeholder="' +
            esc(c.policyStagesPlaceholder) +
            '">' +
            esc(formatPolicyStagesText(current.stages)) +
            '</textarea>',
        ) +
        '</details>',
      async () => {
        const warningPercent = numberValue('polWarn');
        const criticalPercent = numberValue('polCrit');
        const stopPercent = numberValue('polStop');
        if (
          !Number.isInteger(warningPercent) ||
          !Number.isInteger(criticalPercent) ||
          !Number.isInteger(stopPercent) ||
          warningPercent < 1 ||
          stopPercent > 100 ||
          !(warningPercent < criticalPercent && criticalPercent < stopPercent)
        ) {
          message(c.policyThresholdOrder, true);
          return;
        }
        const rows: PolicyModelFormRow[] = Array.from(
          dialog.querySelectorAll<HTMLElement>('[data-pol-model]'),
        ).map((rowEl) => ({
          modelId: rowEl.dataset.polModel!,
          enabled: rowEl.querySelector<HTMLInputElement>('[data-pol-enabled]')?.checked ?? true,
          unitPoints: rowEl.querySelector<HTMLInputElement>('[data-pol-points]')?.value ?? '',
          resolutions: rowEl.querySelector<HTMLInputElement>('[data-pol-res]')?.value ?? '',
          maxSeconds: rowEl.querySelector<HTMLInputElement>('[data-pol-sec]')?.value ?? '',
        }));
        const nextPolicy = buildNextSemesterPolicy(current, {
          warningPercent,
          criticalPercent,
          stopPercent,
          models: rows,
          stagesText: val('polStages'),
        });
        await saved(
          '/semesters/' + segment(data.semesterId) + '/policy',
          {
            previousVersion: String(current.version),
            policy: { ...nextPolicy, version: String(nextPolicy.version) },
          },
          c.policySaved,
        );
      },
    );
  }
  function openRenameSpace(s: Space) {
    modal(
      c.renameSpace,
      input('renameSpaceName', c.newSpaceName, 'text', s.name, 'maxlength="200"'),
      async () => {
        const body = RenameSpaceSchema.parse({ name: val('renameSpaceName') });
        await saved(spacePath(s) + '/rename', body, c.renamed);
      },
    );
  }
  function openPublish(s: Space) {
    const { v } = view;
    const models = MODEL_CATALOG.map(
      (m) =>
        '<label class="check-option"><input type="checkbox" name="models" value="' +
        esc(m.id) +
        '" ' +
        (m.classroomAllowed ? 'checked' : '') +
        '>' +
        esc(m.name) +
        '</label>',
    ).join('');
    modal(
      c.publish,
      input('title', c.title, 'text', '', 'maxlength="200"') +
        v.field(
          c.stageName,
          v.inp(
            'stage',
            s.policy.stages.find((stage) => [c.boards.draft, 'Draft', 'draft'].includes(stage.name))
              ?.name ??
              s.policy.stages[0]?.name ??
              '',
            'text',
            'maxlength="80" list="policyStagesList" placeholder="' + esc(c.stagePlaceholder) + '"',
          ),
        ) +
        stageDatalist(s) +
        v.field(
          c.requirements,
          '<textarea id="requirements" rows="4" maxlength="4000" placeholder="' +
            esc(c.requirementsPlaceholder) +
            '"></textarea>',
        ) +
        v.field(c.dueAt, v.inp('dueAt', '', 'datetime-local')) +
        '<p class="field-hint">' +
        esc(c.dueAtHint) +
        '</p>' +
        v.field(c.billing, v.sel('billing', options(c.mode), 'PER_STEP')) +
        '<label class="check-option"><input type="checkbox" id="classroom" checked>' +
        esc(c.classroom) +
        '</label>' +
        '<label class="check-option"><input type="checkbox" id="manualSubmission">' +
        esc(c.manualSubmissionToggle) +
        '</label><p class="field-hint">' +
        esc(c.manualSubmissionHint) +
        '</p>' +
        '<label class="check-option"><input type="checkbox" id="groupWork">' +
        esc(c.groupWorkToggle) +
        '</label><p class="field-hint">' +
        esc(c.groupWorkHint) +
        '</p><fieldset><legend>' +
        esc(c.models) +
        '</legend>' +
        models +
        '</fieldset>' +
        limitFieldsHtml('limit'),
      async () => {
        const allowedModelIds = Array.from(
          root.querySelectorAll<HTMLInputElement>('input[name=models]:checked'),
        ).map((el) => el.value);
        const requirements = val('requirements').trim();
        const dueAt = fromDatetimeLocalValue(val('dueAt'));
        const stage = val('stage').trim();
        const limits = buildLimitsObject({
          perRun: val('limitPerRun'),
          perDay: val('limitPerDay'),
          concurrent: val('limitConcurrent'),
          maxSeconds: val('limitMaxSeconds'),
          resolutions: val('limitResolutions'),
        });
        const payload = ExtendedPublishAssignmentSchema.parse({
          title: val('title'),
          billingUnit: val('billing'),
          isClassroomMode: checked('classroom'),
          allowedModelIds,
          ...(requirements ? { requirements } : {}),
          ...(dueAt ? { dueAt } : {}),
          ...(stage ? { stage } : {}),
          ...(limits ? { limits } : {}),
          ...(checked('manualSubmission') ? { manualSubmission: true } : {}),
          ...(checked('groupWork') ? { groupWork: true } : {}),
        });
        await saved(spacePath(s) + '/assignments', payload);
      },
    );
  }
  function openEditAssignment(s: Space, assignmentId: string) {
    const a = s.assignments.find((item) => item.id === assignmentId);
    if (!a) return;
    const { v } = view;
    modal(
      c.editAssignment,
      input('editTitle', c.title, 'text', a.title, 'maxlength="200"') +
        v.row(
          c.submissionMode,
          a.manualSubmission ? c.manualSubmissionMode : c.autoSubmissionMode,
        ) +
        v.field(
          c.stageName,
          v.inp(
            'editStage',
            a.stage ?? '',
            'text',
            'maxlength="80" list="policyStagesList" placeholder="' + esc(c.stagePlaceholder) + '"',
          ),
        ) +
        stageDatalist(s) +
        v.field(
          c.requirements,
          '<textarea id="editRequirements" rows="5" maxlength="4000" placeholder="' +
            esc(c.requirementsPlaceholder) +
            '">' +
            esc(a.requirements ?? '') +
            '</textarea>',
        ) +
        '<div class="due-row">' +
        v.field(c.dueAt, v.inp('editDueAt', toDatetimeLocalValue(a.dueAt), 'datetime-local')) +
        v.btn(c.clearDueAt, 'clearDueAt', '', 'ghost small') +
        '</div>' +
        '<p class="field-hint">' +
        esc(c.dueAtHint) +
        '</p>' +
        limitFieldsHtml('editLimit', a.limits) +
        '<label class="check-option"><input type="checkbox" id="editOpen" ' +
        (a.isOpen ? 'checked' : '') +
        '>' +
        esc(c.assignmentOpenToggle) +
        '</label>',
      async () => {
        const stageRaw = val('editStage').trim();
        const limits = buildLimitsObject({
          perRun: val('editLimitPerRun'),
          perDay: val('editLimitPerDay'),
          concurrent: val('editLimitConcurrent'),
          maxSeconds: val('editLimitMaxSeconds'),
          resolutions: val('editLimitResolutions'),
        });
        const body = UpdateAssignmentSchema.parse({
          title: val('editTitle'),
          requirements: val('editRequirements'),
          dueAt: fromDatetimeLocalValue(val('editDueAt')),
          isOpen: checked('editOpen'),
          stage: stageRaw || null,
          limits: limits ?? null,
        });
        await saved(
          spacePath(s) + '/assignments/' + segment(a.id) + '/update',
          body,
          c.assignmentUpdated,
        );
      },
    );
  }
  function openViewAssignment(s: Space, assignmentId: string) {
    const a = s.assignments.find((item) => item.id === assignmentId);
    if (!a) return;
    const { v } = view;
    const modelNames = a.allowedModelIds
      .map((id) => MODEL_CATALOG.find((m) => m.id === id)?.name ?? id)
      .join(' · ');
    const overdue = a.isOpen && isPastDue(a.dueAt);
    const limitBadges = formatAssignmentLimitBadges(a);
    modal(
      a.title,
      v.row(c.status, a.isOpen ? c.open : c.closed) +
        v.row(
          c.submissionMode,
          a.manualSubmission ? c.manualSubmissionMode : c.autoSubmissionMode,
        ) +
        (a.groupWork ? v.row(c.groupWorkBadge, c.yes) : '') +
        (a.stage?.trim() ? v.row(c.stageTag, a.stage.trim()) : '') +
        v.row(c.billing, c.mode[a.billingUnit]) +
        v.row(c.dueAt, formatDueAt(a.dueAt) + (overdue ? ' · ' + c.overdueNotice : '')) +
        v.row(c.assignedModels, modelNames || c.unspecified) +
        (limitBadges.length ? v.row(c.limitsSummary, limitBadges.join(' · ')) : '') +
        '<div class="asgn-detail-req"><strong>' +
        esc(c.requirements) +
        '</strong><p class="asgn-req">' +
        esc(a.requirements?.trim() || c.noRequirements) +
        '</p></div>',
    );
  }
  function renderRosterPreview(space: Space) {
    const preview = $('roster-preview');
    if (!preview) return;
    const raw = val('csv');
    if (!raw.trim()) {
      preview.innerHTML = '';
      return;
    }
    const existingByNumber = new Map<string, string>();
    for (const m of space.view.members ?? []) {
      if (m.studentNumber) existingByNumber.set(m.studentNumber, m.displayName);
    }
    const result = validateRosterCsv(raw);
    let sameExistingCount = 0;
    const conflictNotes: string[] = [];
    for (const r of result.rows) {
      const prevName = existingByNumber.get(r.studentNumber);
      if (prevName !== undefined) {
        if (prevName.trim() === r.name.trim()) sameExistingCount++;
        else
          conflictNotes.push(
            formatCopy(c.rosterExistingConflictHint, { line: r.line, value: r.studentNumber }),
          );
      }
    }
    if (!result.errors.length) {
      const sameNote =
        sameExistingCount > 0
          ? '<p class="field-hint">' +
            esc(formatCopy(c.rosterExistingSameHint, { count: sameExistingCount })) +
            '</p>'
          : '';
      const conflictHtml = conflictNotes.length
        ? '<div class="roster-errors" role="alert"><ul>' +
          conflictNotes
            .slice(0, 10)
            .map((note) => '<li>' + esc(note) + '</li>')
            .join('') +
          '</ul></div>'
        : '';
      preview.innerHTML =
        '<p class="roster-ok">' +
        esc(formatCopy(c.rosterValidCount, { count: result.rows.length })) +
        '</p>' +
        sameNote +
        conflictHtml;
      return;
    }
    const maxVisible = 10;
    const shown = result.errors
      .slice(0, maxVisible)
      .map((err) => '<li>' + esc(err.message) + '</li>')
      .join('');
    const overflow =
      result.errors.length > maxVisible
        ? '<p class="muted">' +
          esc(formatCopy(c.rosterMoreErrors, { count: result.errors.length - maxVisible })) +
          '</p>'
        : '';
    preview.innerHTML =
      '<div class="roster-errors" role="alert"><strong>' +
      esc(formatCopy(c.rosterErrorCount, { count: result.errors.length })) +
      '</strong><ul>' +
      shown +
      '</ul>' +
      overflow +
      '</div>';
  }
  function openCreateAccount() {
    const { v } = view;
    modal(
      c.createAccount,
      '<p class="field-hint">' +
        esc(c.createAccountStaffOnlyHint) +
        '</p>' +
        input('accountName', c.accountName, 'text', '', 'maxlength="128" autocomplete="off"') +
        input(
          'accountDisplayName',
          c.accountDisplayName,
          'text',
          '',
          'maxlength="128" autocomplete="off"',
        ) +
        v.field(
          c.accountRole,
          v.sel(
            'accountRole',
            [
              ['TEACHER', COPY.roles.TEACHER],
              ['TA', COPY.roles.TA],
            ],
            'TEACHER',
          ),
        ) +
        input(
          'accountPassword',
          c.accountPassword,
          'password',
          '',
          'minlength="12" maxlength="1024" autocomplete="new-password"',
        ) +
        input(
          'accountPasswordConfirm',
          c.accountPasswordConfirm,
          'password',
          '',
          'minlength="12" maxlength="1024" autocomplete="new-password"',
        ),
      async () => {
        const password = val('accountPassword');
        if (password.length < 12) {
          message(c.passwordTooShort, true);
          return;
        }
        if (password !== val('accountPasswordConfirm')) {
          message(c.passwordMismatch, true);
          return;
        }
        const body = CreateAccountSchema.parse({
          account: val('accountName'),
          displayName: val('accountDisplayName'),
          role: val('accountRole'),
          password,
        });
        await saved('/accounts', body, c.accountCreated);
      },
    );
  }
  function openToggleAccount(userId: string) {
    const target = data.accounts.find((a) => a.id === userId);
    if (!target || target.id === user.userId) return;
    const nextDisabled = target.status === 'ACTIVE';
    modal(
      nextDisabled ? c.disableAccount : c.enableAccount,
      view.v.row(
        target.displayName,
        sanitizePublicIdentifier(target.account, c.absent) + ' · ' + COPY.roles[target.role],
      ) +
        '<p class="field-hint">' +
        esc(nextDisabled ? c.disableAccountHint : c.enableAccountHint) +
        '</p>' +
        textField('accountReason', c.accountReason),
      async () => {
        const body = UpdateAccountStatusSchema.parse({
          disabled: nextDisabled,
          reason: val('accountReason'),
        });
        await saved('/accounts/' + segment(target.id) + '/status', body, c.accountStatusUpdated);
      },
    );
  }
  function readImageAsDataUrl(file: File, maxDataLength: number): Promise<string> {
    if (!file.type.startsWith('image/')) {
      return Promise.reject(new Error(c.brandFileInvalid));
    }
    const maxBytes = Math.floor((maxDataLength * 3) / 4);
    if (file.size > maxBytes) {
      return Promise.reject(new Error(c.brandFileTooLarge));
    }
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const out = typeof reader.result === 'string' ? reader.result : '';
        if (!out || out.length > maxDataLength) reject(new Error(c.brandFileTooLarge));
        else resolve(out);
      };
      reader.onerror = () => reject(new Error(c.brandFileInvalid));
      reader.readAsDataURL(file);
    });
  }
  function openAdjustment(s: Space, id: string) {
    const admin = role === 'SCHOOL_ADMIN',
      path = spacePath(s) + '/members/' + segment(id);
    const choices = options(c.actions).filter(([k]) =>
      s.type === 'COURSE' ? k !== 'SET_LIMIT' : k !== 'GRANT' && k !== 'RECLAIM',
    );
    modal(
      admin ? c.intervene : c.adjust,
      view.v.field(c.action, view.v.sel('action', choices, choices[0]![0])) +
        input('points', c.points, 'number', '', 'min="0" step="1"') +
        textField('why', c.reason) +
        (admin ? input('approver', c.approver) : ''),
      async () => {
        const body = MemberChangeSchema.parse({
          action: val('action'),
          points: numberValue('points'),
          reason: val('why'),
        });
        if (admin)
          await saved(
            path + '/interventions',
            InterventionSchema.parse({ ...body, approver: val('approver') }),
          );
        else if (body.action === 'GRANT')
          await saved(path + '/grants', { points: body.points, reason: body.reason });
        else await saved(path + '/allowance', body);
      },
    );
  }
  function openImport(s: Space) {
    if (s.type !== 'COURSE') return;
    modal(
      c.import,
      view.v.field(c.rosterFile, '<input id="rosterFile" type="file" accept=".csv,text/csv">') +
        textField('csv', c.csvHint) +
        '<div id="roster-preview" aria-live="polite"></div>',
      async () => {
        const check = validateRosterCsv(val('csv'));
        renderRosterPreview(s);
        if (check.errors.length) {
          message(c.rosterFixErrors, true);
          return;
        }
        const path = spacePath(s) + '/roster/import',
          body = { csv: val('csv') };
        const { imported } = await api(path, RosterResultSchema, {
          body,
          key: keys.key(path, body),
          signal,
        });
        keys.confirmed(path, body);
        await refreshAfterWrite(
          imported === 0 ? c.importedNone : formatCopy(c.imported, { count: imported }),
        );
      },
    );
    rosterImportSpace = s;
  }
  function openReview(id: string) {
    const s = data.items.find((s) => s.submissions.some((w) => w.id === id)),
      sub = s?.submissions.find((w) => w.id === id);
    if (!s || !sub) return;
    const spaceId = s.id;
    const { assignmentId, studentId } = sub;
    const target = () => {
      if (state.page === 'detail' && (state.k !== spaceId || val('monitor') !== assignmentId))
        return;
      return data.items
        .find((item) => item.id === spaceId && item.canManage)
        ?.submissions.find(
          (row) =>
            row.id === id && row.assignmentId === assignmentId && row.studentId === studentId,
        );
    };
    const initial = reviewEdits.get(id);
    let version = initial?.version ?? sub.reviewVersion ?? 0;
    const review = sub.review,
      can = s.canManage && role === 'TEACHER';
    if (can && !target()) throw new RequestError(409, 'REVIEW_CHANGED');
    const assignment = s.assignments.find((item) => item.id === assignmentId);
    const student = s.view.members?.find((item) => item.userId === studentId);
    const delivered =
      s.runs.find((r) => r.id === sub.workflowRunId)?.nodes.flatMap((n) => n.assets) ?? [];
    const mediaLabels: Record<string, string> = { image: c.image, video: c.video, audio: c.audio };
    const choices = delivered
      .map((a, i) => {
        const kind = mediaLabels[mediaKind(a) ?? ''] ?? c.delivery;
        const label = delivered.length > 1 ? c.preview + ' ' + (i + 1) + ' · ' + kind : c.preview;
        return view.v.btn(label, 'asset', a.id, 'ghost small');
      })
      .join('');
    const body = choices
      ? '<div class="actions review-choices">' +
        choices +
        '</div>' +
        (can ? '<section id="review-preview" aria-live="polite"></section>' : '')
      : '';
    modal(
      [
        c.reviewNote,
        assignment?.title,
        student?.displayName,
        sanitizePublicIdentifier(student?.studentNumber, ''),
      ]
        .filter(Boolean)
        .join(' · '),
      view.v.row(
        c.submittedAt,
        new Date(sub.submittedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }),
      ) +
        body +
        (can
          ? button(c.refreshReviews, 'refresh') +
            '<section id="review-change" aria-live="polite" hidden></section>'
          : '') +
        (can
          ? input(
              'score',
              c.score,
              'number',
              initial?.score ?? String(review?.score ?? ''),
              'min="0" max="100" step="1"',
            ) +
            view.v.field(
              c.comment,
              '<textarea required id="comment" maxlength="4000">' +
                esc(initial?.comment ?? review?.comment ?? '') +
                '</textarea>',
            ) +
            '<label class="check-option"><input id="recommend" type="checkbox" ' +
            ((initial?.recommended ?? review?.recommended) ? 'checked' : '') +
            '>' +
            esc(c.recommend) +
            '</label>'
          : review
            ? view.v.row(c.score, String(review.score)) +
              view.v.row(c.comment, review.comment) +
              (review.recommended ? view.v.badge(c.recommend) : '')
            : view.v.empty(c.pending)),
      can ? submitReview : undefined,
    );
    if (!can) return;
    const form = $<HTMLFormElement>('workspace-form');
    const score = $<HTMLInputElement>('score');
    const comment = $<HTMLTextAreaElement>('comment');
    const recommend = $<HTMLInputElement>('recommend');
    const choice = $('review-change');
    const save = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    const path = spacePath(s) + '/submissions/' + segment(id) + '/review';
    const current = () => dialog.open && form.isConnected && !signal.aborted;
    const inputValues = () => ({
      score: score.value,
      comment: comment.value,
      recommended: recommend.checked,
      version,
    });
    form.addEventListener('input', () => reviewEdits.set(id, inputValues()));
    function reconcile() {
      const latest = target();
      if (!latest) {
        save.hidden = true;
        choice.hidden = true;
        message(COPY.errors.api.FORBIDDEN, true);
        return;
      }
      const remote = latest.review;
      const next = latest.reviewVersion ?? 0;
      if (next < version) {
        save.hidden = true;
        choice.hidden = true;
        message(c.savedRefreshFailed, true);
        return;
      }
      const conflict = Boolean(remote && next > version);
      save.hidden = conflict;
      choice.hidden = !conflict;
      if (!remote || !conflict) return;
      message(COPY.errors.api.REVIEW_CHANGED, true);
      choice.innerHTML =
        '<strong>' +
        esc(c.reviewLatest) +
        '</strong>' +
        view.v.row(
          formatCopy(c.graded, { score: remote.score }),
          remote.comment,
          remote.recommended ? view.v.badge(c.recommend) : '',
        ) +
        '<div class="actions"><button class="ghost" type="button" id="use-latest">' +
        esc(c.reviewUseLatest) +
        '</button><button class="btn" type="button" id="keep-edit">' +
        esc(c.reviewKeepEdit) +
        '</button></div>';
      // A decision rebases only onto the version shown here. No write until save.
      function decide(useLatest: boolean) {
        if (busy || !current() || !remote) return;
        version = next;
        if (useLatest) {
          score.value = String(remote.score);
          comment.value = remote.comment;
          recommend.checked = remote.recommended;
          reviewEdits.delete(id);
        } else reviewEdits.set(id, inputValues());
        choice.hidden = true;
        save.hidden = false;
        message(useLatest ? c.reviewLoaded : c.reviewNotSaved);
        score.focus();
      }
      $('use-latest').onclick = () => decide(true);
      $('keep-edit').onclick = () => decide(false);
    }
    checkReview = reconcile;
    if (initial) message(c.reviewNotSaved);
    reconcile();
    async function submitReview() {
      if (!current() || save.hidden) return;
      const row = target();
      if (!row || (row.reviewVersion ?? 0) !== version) {
        reconcile();
        return;
      }
      const sent = inputValues();
      reviewEdits.set(id, sent);
      const body = GradeSubmissionSchema.parse({
        score: sent.score.trim() ? Number(sent.score) : NaN,
        comment: sent.comment,
        recommended: sent.recommended,
        expectedVersion: sent.version,
      });
      try {
        await api(path, IdResultSchema, { body, post: true, expectedUser: user.userId, signal });
      } catch (error) {
        if (!(error instanceof RequestError) || error.code !== 'REVIEW_CHANGED') throw error;
        await refresh();
        if (current()) reconcile();
        return;
      }
      // The server accepted only this snapshot. Typing is allowed during the
      // request and during the subsequent list refresh.
      version = sent.version + 1;
      row.reviewVersion = version;
      row.review = {
        reviewerId: user.userId,
        score: body.score,
        comment: body.comment,
        recommended: body.recommended,
      };
      let refreshed = true;
      try {
        await refresh();
      } catch (error) {
        if (error instanceof RequestError && error.status === 401) throw error;
        refreshed = false;
        if (state.page === 'detail' && !current()) main.innerHTML = retryCard();
        else render();
      }
      const now = inputValues();
      const changed =
        now.score !== sent.score ||
        now.comment !== sent.comment ||
        now.recommended !== sent.recommended;
      if (changed) reviewEdits.set(id, now);
      else reviewEdits.delete(id);
      if (!current()) {
        if (!signal.aborted && !refreshed) message(c.savedRefreshFailed, true);
        return;
      }
      if (changed) {
        message(c.reviewLaterEdits);
        if (refreshed) reconcile();
        return;
      }
      dialog.close();
      message(refreshed ? c.saved : c.savedRefreshFailed, !refreshed);
    }
  }
  function retention(until?: string) {
    if (!until) return '';
    const date = new Date(until);
    const remaining = date.getTime() - Date.now();
    return view.v.row(
      c.boards.retain,
      date.toLocaleString('zh-CN', {
        timeZone: 'Asia/Shanghai',
        dateStyle: 'medium',
        timeStyle: 'short',
        hour12: false,
      }),
      remaining <= 7 * 86400000
        ? view.v.badge(remaining <= 0 ? c.boards.expired : c.boards.soon, 'warn')
        : '',
    );
  }
  function sharingActions(id: string) {
    const r = view.records.find((record) =>
      record.nodes.some((n) => n.assets.some((a) => a.id === id)),
    );
    const a = r?.nodes.flatMap((n) => n.assets).find((a) => a.id === id);
    if (!r || !a) return '';
    const space = data.items.find((s) => s.id === r.space);
    const share =
      role === 'STUDENT' &&
      space?.status === 'ACTIVE' &&
      ['SUCCEEDED', 'PARTIAL_SUCCEEDED'].includes(r.status) &&
      !!mediaKind(a);
    return share
      ? view.v.btn(c.shareGroup, 'shareGroup', id, 'ghost small') +
          (space.type === 'PROJECT'
            ? view.v.btn(c.shareProject, 'shareProject', id, 'ghost small')
            : '') +
          view.v.btn(c.makePrivate, 'makePrivate', id, 'ghost small')
      : '';
  }
  function openAsset(id: string) {
    const r = view.records.find((r) => r.nodes.some((n) => n.assets.some((a) => a.id === id))),
      a = r?.nodes.flatMap((n) => n.assets).find((a) => a.id === id);
    if (!a || !r) return;
    const content =
      media(a, c.delivery) +
      retention(a.retainUntil) +
      view.v.row(c.byteSize, a.byteLength + ' B') +
      '<div class="actions"><a class="btn" href="' +
      esc(assetUrl(id)) +
      '" download>' +
      esc(c.download) +
      '</a>' +
      '<span class="actions" data-sharing-for="' +
      esc(id) +
      '">' +
      sharingActions(id) +
      '</span>' +
      (role === 'STUDENT' &&
      assignmentOpen(
        data.items.find((space) => space.id === r.space),
        r.assignmentId,
      )
        ? view.v.btn(c.useAgain, 'useAgain', r.id, 'ghost')
        : '') +
      '</div>';
    // Replacing the grading form with a second modal discards the teacher's unsaved edits.
    const preview = dialog.open && dialog.querySelector<HTMLElement>('#review-preview');
    if (!preview) return modal(c.preview, content);
    for (const choice of dialog.querySelectorAll<HTMLElement>('.review-choices [data-a="asset"]')) {
      choice.setAttribute('aria-pressed', String(choice.dataset.v === id));
    }
    preview.innerHTML = content;
  }
  function poll(id: string) {
    if (polls.has(id)) return;
    const deadline = Date.now() + 120000;
    const tick = async () => {
      if (signal.aborted) return;
      try {
        const run = await api('/workflows/runs/' + segment(id), RunViewSchema, { signal });
        if (signal.aborted) return;
        if (terminal(run.status)) {
          polls.delete(id);
          await refresh();
          message(c.runStatus[run.status as keyof typeof c.runStatus]);
          return;
        }
        const r = view.records.find((r) => r.id === id);
        if (r && r.status !== run.status) await refresh();
        if (Date.now() < deadline) polls.set(id, setTimeout(tick, 1200));
        else {
          polls.delete(id);
          pausedPolls.add(id);
          message(c.slow);
        }
      } catch (e) {
        polls.delete(id);
        pausedPolls.add(id);
        // A changed session can deny both the save and this background poll.
        // Keep the actionable alert, but still surface unrelated poll failures.
        const draftError = boards.status(state.k, state.asgn)?.error;
        if (
          e instanceof RequestError &&
          e.status === 403 &&
          draftError instanceof RequestError &&
          draftError.status === 403 &&
          draftError.message === e.message &&
          !dialog.open &&
          $('draft-notice')?.hidden === false
        )
          return;
        failure(e);
      }
    };
    polls.set(id, setTimeout(tick, 650));
  }
  async function generate(rerun = false) {
    const { s, assignment: a } = view;
    if (!s || s.status === 'ARCHIVED') return;
    if (!rerun && (!a || !state.draft.trim())) {
      message(c.submitHint, true);
      $('prompt')?.focus();
      return;
    }
    const path = '/workflows/runs' + (rerun ? '/' + segment(state.task) + '/rerun' : '');
    const body = rerun ? { spaceId: s.id } : generationIntent(s.id, a!, state, s.policy);
    const receipt = await api(path, RunAcceptedSchema, {
      body,
      key: keys.key(path, body),
      status: 202,
      signal,
    });
    keys.confirmed(path, body);
    state.task = receipt.runId;
    message(
      formatCopy(c.accepted, { frozen: receipt.frozenPoints, available: receipt.availablePoints }),
    );
    state.page = 'task';
    poll(receipt.runId);
    await refresh();
  }
  async function action(a: string, value: string) {
    if (a === 'logout' || a === 'discardExit') {
      if (a === 'discardExit' && !dialog.querySelector('[data-a="discardExit"]')) return;
      dialog.close();
      root.inert = true;
      try {
        if (a === 'discardExit') boards.discard();
        else {
          const failed = await boards.flush();
          if (failed && !signal.aborted) {
            const course = data?.items.find((item) => item.id === failed.space);
            const task = course?.assignments.find((item) => item.id === failed.task);
            if (task?.isOpen && course?.status === 'ACTIVE')
              go('studio', failed.space, failed.task);
            root.inert = false;
            modal(
              c.boards.unsaved,
              '<p>' +
                esc(
                  [
                    course?.name,
                    task?.title,
                    failed.conflict ? COPY.errors.api.DRAFT_CHANGED : c.boards.saveError,
                  ]
                    .filter(Boolean)
                    .join(' · '),
                ) +
                '</p>' +
                '<div class="actions">' +
                button(c.boards.stay, 'close') +
                (failed.conflict ? '' : button(c.boards.retryExit, 'logout')) +
                button(c.boards.discardExit, 'discardExit') +
                '</div>',
            );
            return;
          }
        }
        if (!signal.aborted) await callbacks.logout();
      } finally {
        root.inert = false;
      }
      return;
    }
    if (a === 'theme') {
      callbacks.theme();
      return;
    }
    if (a === 'close') {
      dialog.close();
      return;
    }
    if (a === 'refresh') {
      pausedPolls.clear();
      if (
        state.page === 'studio' &&
        boards.status(state.k, state.asgn)?.error &&
        boards.status(state.k, state.asgn)?.version === undefined
      )
        await boards.retry(state.k, state.asgn);
      await refresh();
      if (dialog.open && checkReview) {
        message(c.reviewsUpdated);
        checkReview();
      }
      if (
        state.page === 'task' &&
        state.task &&
        !terminal(view.records.find((r) => r.id === state.task)?.status ?? '')
      )
        poll(state.task);
      return;
    }
    if (!view) return;
    const { s, v, records } = view;
    switch (a) {
      case 'progressFilter':
        state.progressFilter = value;
        break;
      case 'nav':
        if ((menus[role] as readonly string[]).includes(value)) {
          if (role === 'TEACHER' && value === 'reviews') return refresh(true);
          await refresh();
          go(value as Page);
        }
        return;
      case 'space':
        go('detail', value);
        return;
      case 'openStudio':
        go('studio', value);
        return;
      case 'launch': {
        const [k, id] = value.includes('|') ? value.split('|') : [state.k, value];
        go('studio', k, id);
        return;
      }
      case 'search':
        state.query = val('searchText');
        break;
      case 'create':
        openCreate();
        return;
      case 'createSemester':
        if (role === 'SCHOOL_ADMIN') openCreateSemester();
        return;
      case 'editPolicy':
        if (role === 'SCHOOL_ADMIN' && data.semesterPolicy && !data.semesterPolicyUnavailable) {
          openPolicyEditor();
        }
        return;
      case 'addAssistant':
        if (s && role === 'TEACHER' && s.canManage && !s.assistantsUnavailable) {
          openAddAssistant(s);
        }
        return;
      case 'removeAssistant':
        if (s && role === 'TEACHER' && s.canManage) openRemoveAssistant(s, value);
        return;
      case 'exportProgress':
        if (s && role === 'TEACHER' && s.canManage) {
          const link = document.createElement('a');
          link.href = '/api/v1/spaces/' + segment(s.id) + '/progress.csv';
          link.download = 'progress.csv';
          link.click();
        }
        return;
      case 'rejectSupplement':
        if (s && role === 'SCHOOL_ADMIN') openRejectSupplement(s, value);
        return;
      case 'submitWork': {
        if (role !== 'STUDENT') return;
        const [spaceId, runId] = value.split('|');
        if (!spaceId || !runId) return;
        await saved(
          '/spaces/' + segment(spaceId) + '/runs/' + segment(runId) + '/submit-work',
          {},
          c.workSubmitted,
        );
        return;
      }
      case 'removeMember':
        if (s && role === 'TEACHER' && s.canManage) openRemoveMember(s, value);
        return;
      case 'assignGroup':
        if (s && role === 'TEACHER' && s.canManage && !s.groupsUnavailable)
          openAssignGroup(s, value);
        return;
      case 'clearGroup': {
        const inputEl = $<HTMLInputElement>('groupName');
        if (inputEl) inputEl.value = '';
        return;
      }
      case 'dailyLimit':
        if (s?.canManage)
          modal(
            c.spaceDaily,
            v.field(
              c.studentDaily,
              v.inp(
                'dailyLimit',
                String(s.view.dailyRunLimit ?? ''),
                'number',
                'min="1" max="100000" placeholder="' + esc(c.unsetDaily) + '"',
              ),
            ),
            async () =>
              saved(spacePath(s) + '/daily-limit', {
                dailyRunLimit: val('dailyLimit') === '' ? null : numberValue('dailyLimit'),
              }),
          );
        return;
      case 'renameSpace':
        if (s && s.canManage) openRenameSpace(s);
        return;
      case 'detailFunds':
        go('wallet', value);
        return;
      case 'publish':
        if (s) openPublish(s);
        return;
      case 'editAssignment':
        if (s && s.canManage) openEditAssignment(s, value);
        return;
      case 'viewAssignment':
        if (s) openViewAssignment(s, value);
        return;
      case 'clearDueAt': {
        const inputEl = $<HTMLInputElement>('editDueAt');
        if (inputEl) inputEl.value = '';
        return;
      }
      case 'toggleAssignmentOpen':
        if (s && s.canManage) {
          const target = s.assignments.find((item) => item.id === value);
          if (target) {
            const preservedLimits = target.limits
              ? buildLimitsObject({
                  perRun: target.limits.perRun != null ? String(target.limits.perRun) : '',
                  perDay: target.limits.perDay != null ? String(target.limits.perDay) : '',
                  concurrent:
                    target.limits.concurrent != null ? String(target.limits.concurrent) : '',
                  maxSeconds:
                    target.limits.maxSeconds != null ? String(target.limits.maxSeconds) : '',
                  resolutions: target.limits.resolutions?.join(', ') ?? '',
                })
              : undefined;
            const body = UpdateAssignmentSchema.parse({
              title: target.title,
              requirements: target.requirements ?? '',
              dueAt: target.dueAt ?? null,
              isOpen: !target.isOpen,
              ...(target.stage?.trim() ? { stage: target.stage.trim() } : {}),
              ...(preservedLimits ? { limits: preservedLimits } : {}),
            });
            await saved(
              spacePath(s) + '/assignments/' + segment(target.id) + '/update',
              body,
              c.assignmentUpdated,
            );
          }
        }
        return;
      case 'createAccount':
        if (role === 'SCHOOL_ADMIN') openCreateAccount();
        return;
      case 'correctName': {
        const target = data.accounts.find(
          (item) => item.id === value && item.role === 'STUDENT' && item.verified,
        );
        if (!target || role !== 'SCHOOL_ADMIN') return;
        modal(
          c.correctName,
          view.v.row(target.account, target.displayName) +
            textField('newStudentName', c.studentGate.nameLabel) +
            textField('changeEvidence', c.accountReason),
          async () =>
            saved('/accounts/' + segment(target.id) + '/student-name', {
              previous: target.displayName,
              name: val('newStudentName').trim(),
              reason: val('changeEvidence').trim(),
            }),
        );
        return;
      }
      case 'toggleAccount':
        if (role === 'SCHOOL_ADMIN') openToggleAccount(value);
        return;
      case 'useCampusLogo': {
        const el = $<HTMLInputElement>('brandLogoUrl');
        if (el) el.value = BUILTIN_SCHOOL_LOGO_URL;
        return;
      }
      case 'clearBrandLogo': {
        const el = $<HTMLInputElement>('brandLogoUrl');
        if (el) el.value = '';
        return;
      }
      case 'useCampusBg': {
        const el = $<HTMLInputElement>('brandBgUrl');
        if (el) el.value = BUILTIN_CAMPUS_BG_URL;
        return;
      }
      case 'clearBrandBg': {
        const el = $<HTMLInputElement>('brandBgUrl');
        if (el) el.value = '';
        return;
      }
      case 'clearBrandAccentColor': {
        const el = $<HTMLInputElement>('brandAccentColor');
        if (el) el.value = '';
        return;
      }
      case 'saveBrand':
        if (role === 'SCHOOL_ADMIN') {
          try {
            const savedBrand = saveBrandConfig({
              schoolName: val('brandSchoolName'),
              productName: val('brandProductName'),
              logoUrl: val('brandLogoUrl'),
              backgroundUrl: val('brandBgUrl'),
              themeMode: val('brandThemeMode') as BrandThemeMode,
              accentPreset: val('brandAccent') as BrandAccentPreset,
              accentColor: val('brandAccentColor'),
              smsLoginEnabled: checked('brandSmsLogin'),
            });
            if (savedBrand.themeMode === 'light' || savedBrand.themeMode === 'dark') {
              document.documentElement.dataset.theme = savedBrand.themeMode;
              try {
                localStorage.setItem('campus_theme', savedBrand.themeMode);
              } catch {
                /* private browsing */
              }
            }
            syncBrandChrome();
            render();
            message(c.brandSaved);
          } catch (err) {
            message(err instanceof Error ? err.message : c.brandInvalidUrl, true);
          }
        }
        return;
      case 'resetBrand':
        if (role === 'SCHOOL_ADMIN') {
          resetBrandConfig();
          document.documentElement.dataset.theme = 'light';
          try {
            localStorage.setItem('campus_theme', 'light');
          } catch {
            /* private browsing */
          }
          syncBrandChrome();
          render();
          message(c.brandResetDone);
        }
        return;
      case 'editCap':
        if (s) openAdjustment(s, value);
        return;
      case 'import':
        if (s && s.type === 'COURSE') openImport(s);
        return;
      case 'memo':
        if (s)
          modal(
            c.register,
            input('points', c.points, 'number', '', 'min="1"') +
              textField('why', c.supplementReason),
            async () =>
              saved(
                spacePath(s) + '/supplements',
                SupplementSchema.parse({ points: numberValue('points'), evidence: val('why') }),
              ),
          );
        return;
      case 'approve':
        if (s) await saved(spacePath(s) + '/supplements/' + segment(value) + '/approve');
        return;
      case 'fund':
        if (s) {
          const reserve = val('fundtype') === 'RESERVE',
            points = numberValue('fundamt');
          await saved(
            spacePath(s) + (reserve ? '/reserve-allocations' : '/allocations'),
            reserve
              ? ReserveAllocationSchema.parse({ points, evidence: val('proof') })
              : AllocationSchema.parse({ points, reason: val('proof') }),
          );
        }
        return;
      case 'gateway':
        if (data.budget)
          modal(
            data.budget.isPausedByAdmin ? c.resume : c.pause,
            textField('why', c.reason),
            async () =>
              saved(
                '/semesters/' + segment(data.semesterId) + '/order-control',
                BudgetControlSchema.parse({
                  paused: !data.budget!.isPausedByAdmin,
                  reason: val('why'),
                }),
              ),
          );
        return;
      case 'archive':
        if (s)
          modal(c.archive, v.row(c.selectSpace, s.name) + textField('why', c.reason), async () =>
            saved(spacePath(s) + '/archive', ReasonSchema.parse({ reason: val('why') })),
          );
        return;
      case 'swap':
        if (s) {
          const newOwnerId = val('toTeacher');
          modal(
            c.handover,
            v.row(c.handoverTo, data.teachers.find((t) => t.id === newOwnerId)?.displayName ?? ''),
            async () => saved(spacePath(s) + '/handover', HandoverSchema.parse({ newOwnerId })),
          );
        }
        return;
      case 'leave':
        if (s)
          modal(c.exit, v.row(c.selectSpace, s.name), async () => {
            await api(spacePath(s) + '/exit', ExitResultSchema, { post: true, signal });
            dialog.close();
            await refresh();
            go('home');
          });
        return;
      case 'export': {
        const q = new URLSearchParams(
          Object.entries(value === 'filtered' ? ledgerFilters(state) : {}).filter(
            (x): x is [string, string] => typeof x[1] === 'string',
          ),
        );
        const link = document.createElement('a');
        link.href = '/api/v1/ledger/export.csv?' + q;
        link.download = 'ledger.csv';
        link.click();
        return;
      }
      case 'studioMod':
      case 'pickNode': {
        const m = modules.find((m) => (a === 'studioMod' ? m[0] === value : m[2] === value));
        if (m) {
          state.studioMod = m[0];
          state.node = m[2];
          if (state.outputMode === 'all')
            state.modelGroup = m[2] === 'vid' ? 'vid' : m[2] === 'aud' ? 'aud' : 'img';
          if (m[0] === 'director') state.previewStep = 2;
        }
        break;
      }
      case 'modelGroup':
        if (value === 'img' || value === 'vid' || value === 'aud') state.modelGroup = value;
        break;
      case 'model': {
        const slot = (state.modelGroup + 'Model') as 'imgModel' | 'vidModel' | 'audModel';
        state[slot] = state[slot] === value ? '' : value;
        if (state.modelGroup === 'img') state.imgResolution = '';
        if (state.modelGroup === 'vid') {
          state.vidResolution = '';
          state.vidDuration = '';
        }
        break;
      }
      case 'previewStep':
        state.previewStep = Number(value);
        break;
      case 'setCamera':
        state.camera = value;
        break;
      case 'setRatio':
        state.ratio = value;
        break;
      case 'toggleLock':
        state.lockStyle = !state.lockStyle;
        break;
      case 'storyboard': {
        if (!state.draft.trim()) {
          message(c.submitHint, true);
          return;
        }
        const parts = state.draft
          .trim()
          .split(/[\n.!?\u3002\uff1b]+/)
          .filter(Boolean);
        state.shots = Array.from({ length: 4 }, (_, i) => (parts[i] ?? '').slice(0, 100));
        break;
      }
      case 'zoomIn':
        canvas.scale(1.2);
        return;
      case 'zoomOut':
        canvas.scale(1 / 1.2);
        return;
      case 'zoomFit':
        canvas.fit();
        return;
      case 'savePrivate': {
        const current = boards.status(state.k, state.asgn);
        if (current?.error && !current.pending && current.version === undefined) {
          if (await boards.retry(state.k, state.asgn)) message(c.boards.restored);
        } else if (await boards.save(state.k, state.asgn, state)) message(c.boards.saved);
        return;
      }
      case 'retryDraft': {
        const dirty = !!boards.status(state.k, state.asgn)?.pending;
        if (await boards.retry(state.k, state.asgn))
          message(dirty ? c.boards.saved : c.boards.restored);
        return;
      }
      case 'keepLocal':
      case 'keepRemote':
        if (await boards.resolve(state.k, state.asgn, a === 'keepLocal'))
          message(a === 'keepLocal' ? c.boards.saved : c.boards.restored);
        return;
      case 'shareBoard': {
        const space = state.k,
          task = state.asgn;
        const confirmShare = await boards.prepareShare(space, task, state);
        if (signal.aborted || state.page !== 'studio' || space !== state.k || task !== state.asgn)
          return;
        modal(c.boards.share, '<p>' + esc(c.boards.confirm) + '</p>', async () => {
          // Consume the confirmation once, including on a stale version or a failed request.
          formAction = undefined;
          dialog.close();
          if (state.page !== 'studio' || space !== state.k || task !== state.asgn) return;
          if (await confirmShare(state)) message(c.boards.sent);
        });
        return;
      }
      case 'teachingSnapshots': {
        if (!s || s.id !== value) return;
        const html = await teachingSnapshots(value, signal);
        if (view.s?.id === value && !signal.aborted) modal(c.boards.shared, html);
        return;
      }
      case 'generate':
        await generate();
        return;
      case 'retryRun':
        await generate(true);
        return;
      case 'cancelRun':
        await saved('/workflows/runs/' + segment(value) + '/cancel');
        poll(value);
        return;
      case 'task': {
        const r = records.find((r) => r.id === value);
        if (r) {
          state.task = r.id;
          go('task', r.space, r.assignmentId);
          if (!terminal(r.status)) poll(r.id);
        }
        return;
      }
      case 'work':
        openReview(value);
        return;
      case 'galleryExpiry':
        state.galleryExpiry = value;
        break;
      case 'gallerySelected':
        resetGallery(!state.gallerySelected);
        break;
      case 'galleryReset':
        resetGallery(state.gallerySelected);
        break;
      case 'galleryClear':
        state.gallerySelection.clear();
        resetGallery();
        break;
      case 'sharedWorks': {
        if (!s || value !== s.id) return;
        const list = await api(spacePath(s) + '/shared-assets', SharedAssetsSchema, { signal });
        if (signal.aborted || view.s?.id !== value) return;
        if (!list.length) {
          modal(c.sharedWorks, v.empty(c.noneShared));
          return;
        }
        const kinds = { image: c.image, audio: c.audio, video: c.video };
        modal(
          c.sharedWorks,
          v.field(
            c.boards.mediaType,
            v.sel('mediaType', [['', c.boards.allMedia], ...Object.entries(kinds)], ''),
          ) +
            (s.type === 'PROJECT'
              ? v.field(
                  c.boards.scope,
                  v.sel(
                    'mediaScope',
                    [
                      ['', c.boards.allScope],
                      ['PROJECT', c.projectScope],
                      ['GROUP', c.teamScope],
                    ],
                    '',
                  ),
                )
              : '') +
            '<section id="sharedResults" aria-live="polite"></section>',
        );
        const results = $('sharedResults');
        const filter = () => {
          if (view.s?.id !== value || signal.aborted) {
            results.replaceChildren();
            return;
          }
          const type = val('mediaType'),
            scope = val('mediaScope');
          const matches = list.filter(
            (item) => (!type || mediaKind(item) === type) && (!scope || item.scope === scope),
          );
          const total = matches.reduce((sum, item) => sum + BigInt(item.byteLength), 0n);
          results.innerHTML = !matches.length
            ? v.empty(c.boards.noMatch)
            : v.row(
                s.name,
                matches.length +
                  ' / ' +
                  list.length +
                  ' · ' +
                  formatPoints(total.toString()) +
                  ' B',
              ) +
              matches
                .map(
                  (item) =>
                    '<article>' +
                    v.row(
                      item.title,
                      item.author + ' · ' + (item.scope === 'GROUP' ? c.teamScope : c.projectScope),
                      v.badge(
                        kinds[mediaKind(item) as keyof typeof kinds] ?? c.noPreview,
                        'neutral',
                      ),
                    ) +
                    media(item, item.title) +
                    retention(item.retainUntil) +
                    '<a class="btn ghost" href="' +
                    esc(assetUrl(item.id)) +
                    '" download>' +
                    esc(c.download) +
                    ' · ' +
                    esc(formatPoints(item.byteLength)) +
                    ' B</a></article>',
                )
                .join('');
        };
        $('mediaType').addEventListener('change', filter);
        $('mediaScope')?.addEventListener('change', filter);
        filter();
        return;
      }
      case 'shareGroup':
      case 'shareProject':
      case 'makePrivate': {
        const scope = a === 'makePrivate' ? 'PRIVATE' : a === 'shareGroup' ? 'GROUP' : 'PROJECT';
        const title =
          scope === 'PRIVATE' ? c.makePrivate : scope === 'GROUP' ? c.shareGroup : c.shareProject;
        modal(
          title,
          '<p>' + esc(scope === 'PRIVATE' ? c.withdrawScope : c.confirmScope) + '</p>',
          async () => saved('/assets/' + segment(value) + '/share', { scope }, c.visibilitySaved),
        );
        return;
      }
      case 'asset':
        openAsset(value);
        return;
      case 'workAsset': {
        const [id, index] = value.split('|');
        const w = view.works.find((w) => w.id === id);
        const r = records.find((r) => r.id === w?.task);
        const asset = r?.nodes.flatMap((n) => n.assets)[Number(index)];
        if (asset) openAsset(asset.id);
        return;
      }
      case 'useAgain': {
        const r = records.find((r) => r.id === value);
        if (
          r &&
          assignmentOpen(
            data.items.find((space) => space.id === r.space),
            r.assignmentId,
          )
        ) {
          go('studio', r.space, r.assignmentId);
          state.draft = r.prompt;
          state.source = r.id;
          message(c.copyDraft);
        }
        break;
      }
      default:
        return;
    }
    if (['setRatio', 'setCamera', 'toggleLock', 'storyboard', 'useAgain', 'model'].includes(a))
      queueBoard();
    render();
  }
  function syncSelectors() {
    // Native controls update before dispatch. Keep the visible object and
    // request target together, including after a render during a pending save.
    for (const el of main.querySelectorAll('select')) {
      if (busy && !el.disabled) {
        el.dataset.busyLock = 'true';
        el.disabled = true;
      } else if (!busy && el.dataset.busyLock) {
        delete el.dataset.busyLock;
        el.disabled = false;
      }
    }
  }
  async function dispatch(fn: () => Promise<void>) {
    if (busy) return;
    busy = true;
    syncSelectors();
    root.setAttribute('aria-busy', 'true');
    const submitBtn = dialog.open
      ? dialog.querySelector<HTMLButtonElement>('#workspace-form button[type="submit"]')
      : null;
    const prevSubmitLabel = submitBtn?.textContent ?? '';
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = c.saving;
    }
    try {
      await fn();
    } catch (e) {
      failure(e);
    } finally {
      if (submitBtn && submitBtn.isConnected) {
        submitBtn.disabled = false;
        submitBtn.textContent = prevSubmitLabel || c.save;
      }
      busy = false;
      syncSelectors();
      root.removeAttribute('aria-busy');
      if (pendingPage && !signal.aborted) {
        const page = pendingPage;
        pendingPage = undefined;
        if (page.action !== 'space' || data?.items.some((space) => space.id === page.value))
          void dispatch(() => action(page.action, page.value));
      }
    }
  }
  root.addEventListener(
    'click',
    (e) => {
      const el = (e.target as Element).closest<HTMLElement>('[data-a]');
      if (!el || el.matches(':disabled')) return;
      e.preventDefault();
      if (busy && el.dataset.a === 'logout') {
        pendingPage = { action: 'logout', value: '' };
        return;
      }
      if (
        busy &&
        el.dataset.a === 'nav' &&
        (menus[role] as readonly string[]).includes(el.dataset.v ?? '')
      ) {
        pendingPage = { action: 'nav', value: el.dataset.v! };
        return;
      }
      if (
        busy &&
        el.dataset.a === 'space' &&
        el.dataset.v &&
        data?.items.some((space) => space.id === el.dataset.v)
      ) {
        pendingPage = { action: 'space', value: el.dataset.v };
        return;
      }
      void dispatch(() => action(el.dataset.a!, el.dataset.v ?? ''));
    },
    { signal },
  );
  root.addEventListener(
    'submit',
    (e) => {
      if ((e.target as HTMLElement | null)?.id !== 'workspace-form') return;
      e.preventDefault();
      if (formAction) void dispatch(formAction);
    },
    { signal },
  );
  root.addEventListener(
    'input',
    (e) => {
      const el = e.target as HTMLInputElement;
      const key = ({ prompt: 'draft', styleRef: 'styleRef', narration: 'narration' } as const)[
        el.id as 'prompt' | 'styleRef' | 'narration'
      ];
      if (key) state[key] = el.value;
      if (el.dataset.shot !== undefined) state.shots[Number(el.dataset.shot)] = el.value;
      if (key || el.dataset.shot !== undefined) queueBoard();
      if (el.id === 'searchText' && state.page === 'ledger') {
        state.query = el.value;
        const next = presentation(user, state, data);
        const wrapper = document.createElement('div');
        wrapper.innerHTML = next.v.ledgerPage();
        for (const id of ['ledgerResults', 'ledgerCount'])
          $(id).replaceChildren(...wrapper.querySelector('#' + id)!.childNodes);
      }
      if (el.id === 'studentFilter' && state.page === 'detail' && view?.s) {
        state.studentFilter = el.value;
        const next = presentation(user, state, data);
        const target = $('classProgressList');
        if (target && next.s) target.innerHTML = next.classProgressRows(next.s);
      }
      if (el.id === 'accountSearch' && state.page === 'accounts') {
        state.accountQuery = el.value;
        const next = presentation(user, state, data);
        const tableState = next.accountsTable();
        const wrap = $('accountsTableWrap');
        const count = $('accountsCount');
        if (wrap) wrap.innerHTML = tableState.html;
        if (count) count.textContent = String(tableState.count);
      }
      if (el.id === 'csv' && dialog.open && rosterImportSpace) {
        renderRosterPreview(rosterImportSpace);
      }
      if (el.id === 'vidDuration' && state.page === 'studio') {
        state.vidDuration = el.value;
        queueBoard();
      }
    },
    { signal },
  );
  root.addEventListener(
    'change',
    (e) => {
      const el = e.target as HTMLInputElement;
      if (el.dataset.galleryId && state.page === 'gallery') {
        const id = el.dataset.galleryId;
        if (el.checked) state.gallerySelection.add(id);
        else state.gallerySelection.delete(id);
        render();
        for (const option of main.querySelectorAll<HTMLInputElement>('[data-gallery-id]'))
          if (option.dataset.galleryId === id) option.focus({ preventScroll: true });
        return;
      }
      void dispatch(async () => {
        switch (el.id) {
          case 'termPick': {
            const previous = term;
            try {
              term = el.value;
              await refresh();
            } catch (error) {
              term = el.value = previous;
              throw error;
            }
            state.gallerySelection.clear();
            resetGallery();
            return;
          }
          case 'spacePick':
            draftFor(el.value);
            break;
          case 'outputMode':
            state.outputMode = el.value;
            if (el.value === 'img' || el.value === 'vid') state.modelGroup = el.value;
            if (el.value === 'all') state.referenceAssetId = '';
            queueBoard();
            break;
          case 'referenceAsset':
            state.referenceAssetId = el.value;
            state.imgResolution = state.vidResolution = state.vidDuration = '';
            queueBoard();
            break;
          case 'assignPick':
            draftFor(state.k, el.value);
            break;
          case 'monitor':
            state.monitor = el.value;
            state.studentFilter = '';
            state.progressFilter = 'all';
            break;
          case 'filter':
          case 'gallerySpace':
          case 'galleryType':
          case 'accountRoleFilter':
          case 'accountStatusFilter':
          case 'filterSpace':
          case 'filterActor':
          case 'filterEvent':
          case 'ledgerSort':
          case 'soundtrack':
          case 'imgResolution':
          case 'vidResolution':
          case 'vidDuration':
            state[el.id] = el.value;
            if (['soundtrack', 'imgResolution', 'vidResolution', 'vidDuration'].includes(el.id))
              queueBoard();
            break;
          case 'rosterFile': {
            const file = el.files?.[0];
            if (file) {
              if (file.size > 128000) throw new RequestError(400, 'INVALID_ROSTER');
              $<HTMLTextAreaElement>('csv').value = await file.text();
              if (rosterImportSpace) renderRosterPreview(rosterImportSpace);
            }
            return;
          }
          case 'brandLogoFile': {
            const file = el.files?.[0];
            if (file) {
              try {
                $<HTMLInputElement>('brandLogoUrl').value = await readImageAsDataUrl(
                  file,
                  MAX_LOGO_DATA_LENGTH,
                );
              } catch (err) {
                message(err instanceof Error ? err.message : c.brandFileInvalid, true);
              }
            }
            return;
          }
          case 'brandBgFile': {
            const file = el.files?.[0];
            if (file) {
              try {
                $<HTMLInputElement>('brandBgUrl').value = await readImageAsDataUrl(
                  file,
                  MAX_BG_DATA_LENGTH,
                );
              } catch (err) {
                message(err instanceof Error ? err.message : c.brandFileInvalid, true);
              }
            }
            return;
          }
          default:
            return;
        }
        render(true);
      });
    },
    { signal },
  );
  signal.addEventListener(
    'abort',
    () => {
      callbacks.onPortalHosts?.(null);
      themeObserver.disconnect();
      for (const timer of polls.values()) clearTimeout(timer);
      polls.clear();
      dialog.close();
    },
    { once: true },
  );
  main.innerHTML = '<p class="empty" role="status">' + esc(c.loading) + '</p>';
  void refresh().catch((e) => {
    if (signal.aborted) return;
    main.innerHTML = retryCard();
    failure(e);
  });
  return abort;
}
