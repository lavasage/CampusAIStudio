import {
  COPY,
  MODEL_CATALOG,
  SEMESTER_BUDGET_DEFAULTS,
  copyLabel,
  formatCopy,
  type SessionUser,
  type CampusRun,
  type LedgerQuery,
  type Deliverable,
} from '@campus-ai/shared';
import { createViews } from 'virtual:campus-prototype';
import {
  assetUrl,
  assignmentOpen,
  c,
  createDraft,
  escapeHtml as esc,
  formatPoints,
  modules,
  safeQuote,
  categories,
  type CampusData,
  type Space,
  type Draft,
} from './campus-data.js';
import { CAMPUS_TIME_ZONE, formatDueAt, isPastDue } from './contracts.js';
import { sanitizePublicIdentifier } from './auth-contracts.js';
import {
  canManuallySubmitRun,
  effectiveModelSpecs,
  effectiveModelUnitPoints,
  gatewayRoute,
  formatAssignmentLimitBadges,
  isModelAllowedForAssignment,
  isModelEnabledByPolicy,
} from './policy.js';
import { isBrandCustomized, loadBrandConfig } from '../brand.js';

export const menus = {
  SCHOOL_ADMIN: [
    'home',
    'spaces',
    'members',
    'claims',
    'accounts',
    'wallet',
    'handover',
    'ledger',
    'brand',
  ],
  TEACHER: ['home', 'spaces', 'members', 'claims', 'reviews', 'studio', 'tasks', 'ledger'],
  TA: ['home', 'spaces', 'members'],
  STUDENT: [
    'home',
    'spaces',
    'studio',
    'tasks',
    'gallery',
    'reviews',
    'ledger',
    'invites',
    'account',
  ],
} as const;
export type CampusRole = keyof typeof menus;
const ledgerReasons = new Map<string, Readonly<Record<string, string>>>(
  Object.entries(c.ledgerReasons),
);
export const menuLabels = {
  home: c.home,
  spaces: c.spaces,
  members: c.members,
  claims: c.claimsNav,
  accounts: c.accounts,
  wallet: c.wallet,
  handover: c.handover,
  ledger: c.ledger,
  brand: c.brandPage,
  reviews: c.reviews,
  studio: c.studio,
  tasks: c.tasks,
  gallery: c.gallery,
  invites: c.invitesNav,
  account: c.studentAccountNav,
  detail: c.detail,
  task: c.task,
};
export type Page = keyof typeof menuLabels;
export function initialUI() {
  return {
    page: 'home' as Page,
    k: '',
    asgn: '',
    monitor: '',
    task: '',
    gallerySpace: 'all',
    galleryType: 'all',
    galleryExpiry: 'all',
    gallerySelected: false,
    gallerySelection: new Set<string>(),
    tab: 'jobs',
    filter: 'all',
    query: '',
    studentFilter: '',
    progressFilter: 'all',
    accountRoleFilter: 'all',
    accountStatusFilter: 'all',
    accountQuery: '',
    filterSpace: 'all',
    filterActor: 'all',
    filterEvent: 'all',
    ledgerSort: 'time_desc',
    ...createDraft(),
  };
}
export type UI = ReturnType<typeof initialUI>;
export function ledgerFilters(ui: UI): LedgerQuery {
  const sortMap: Record<string, LedgerQuery['sort']> = {
    qty_asc: 'consumed_asc',
    qty_desc: 'consumed_desc',
    amount_asc: 'amount_asc',
    amount_desc: 'amount_desc',
    time_desc: 'time_desc',
  };
  return {
    ...(ui.filterSpace !== 'all' && { spaceId: ui.filterSpace }),
    ...(ui.filterActor !== 'all' && { actorId: ui.filterActor }),
    ...(ui.filterEvent !== 'all' && { eventType: ui.filterEvent }),
    ...(ui.query.trim() && { q: ui.query.trim() }),
    sort: sortMap[ui.ledgerSort],
  };
}
export const spacePath = (s: Space) => '/spaces/' + encodeURIComponent(s.id);
export const mediaKind = (asset: Deliverable) =>
  /^(image\/(png|jpeg|gif|avif|webp)|video\/(webm|mp4)|audio\/(mpeg|ogg|wav))$/.test(
    asset.contentType,
  )
    ? asset.contentType.split('/')[0]
    : '';
export function media(asset: Deliverable, label: string) {
  const kind = mediaKind(asset),
    url = esc(assetUrl(asset.id, true));
  if (kind === 'image')
    return '<img class="delivery-preview" alt="' + esc(label) + '" src="' + url + '">';
  if (kind === 'video' || kind === 'audio')
    return (
      '<' +
      kind +
      ' class="delivery-preview" controls preload="metadata" src="' +
      url +
      '"></' +
      kind +
      '>'
    );
  return '<p>' + esc(c.noPreview) + '</p>';
}
function member(
  status: string,
  name: string,
  studentNumber: string,
  available = '0',
  settled = '0',
  frozen = '0',
  locked = '0',
  limit?: string,
) {
  return {
    name,
    studentNumber,
    statusCode: status,
    status:
      status === 'ARCHIVED'
        ? c.archived
        : status === 'ACTIVE'
          ? c.onRoster
          : status === 'EXITED'
            ? c.exited
            : c.pendingExit,
    available,
    settled,
    frozen,
    locked,
    cap: limit ?? String(BigInt(available) + BigInt(settled) + BigInt(frozen) + BigInt(locked)),
  };
}
function spaceProjection(s: Space, user: SessionUser) {
  const v = s.view;
  const members: Record<string, ReturnType<typeof member>> = Object.create(null);
  for (const m of v.members ?? [])
    members[m.userId] = member(
      m.status,
      m.displayName,
      sanitizePublicIdentifier(m.studentNumber, c.absent),
      m.availablePoints,
      m.settledPoints,
      m.taskFrozenPoints,
      m.adminFrozenPoints,
      m.personalLimitPoints,
    );
  if (user.role === 'STUDENT')
    members[user.userId] = member(
      s.status,
      user.displayName,
      sanitizePublicIdentifier(user.account, c.absent),
      v.myAvailablePoints,
      v.mySettledPoints,
      v.myTaskFrozenPoints,
      v.myAdminFrozenPoints,
      v.myLimitPoints,
    );
  return {
    id: s.id,
    title: s.name,
    kind: s.type === 'PROJECT' ? 'project' : 'course',
    closed: s.status === 'ARCHIVED',
    owner: s.ownerName ?? c.absent,
    milestone: s.assignments[0]?.title ?? c.noAssignment,
    fund: v.budgetPoints ?? '0',
    members,
    assignments: s.assignments.map((a) => ({
      id: a.id,
      name: a.title,
      classroom: a.isClassroomMode,
      due: formatDueAt(a.dueAt),
    })),
    view: v,
    canManage: s.canManage,
  };
}
export function presentation(user: SessionUser, ui: UI, data: CampusData) {
  const student = user.role === 'STUDENT',
    teacher = user.role === 'TEACHER',
    admin = user.role === 'SCHOOL_ADMIN',
    ta = user.role === 'TA';
  const s = data.items.find((s) => s.id === ui.k),
    assignment = s?.assignments.find((a) => a.id === ui.asgn);
  const spaces = data.items.map((s) => [s.id, spaceProjection(s, user)] as const);
  const indexed = new Map(spaces),
    spaceOf = (id: string) => indexed.get(id);
  const records = data.items.flatMap((space) => space.runs.map((r) => ({ ...r, space: space.id })));
  const tasks = records.map((r) => ({
    ...r,
    student: r.studentId,
    assets: r.nodes.flatMap((n) => n.assets),
    objects: r.nodes.flatMap((n) => n.assets.map((a) => ({ file: a.id }))),
  }));
  const works = data.items.flatMap((space) =>
    space.submissions.map((w) => {
      const r = tasks.find((r) => r.id === w.workflowRunId),
        title = space.assignments.find((a) => a.id === w.assignmentId)?.title ?? c.assignment;
      return {
        id: w.id,
        space: space.id,
        student: w.studentId,
        task: w.workflowRunId,
        title,
        stage: title,
        assets: r?.assets.map((_, i) => i) ?? [],
        statusCode: w.review ? 'REVIEWED' : 'PENDING',
        status: w.review ? c.reviewed : c.pending,
        score: w.review?.score,
        excellent: w.review?.recommended,
        points: r?.settledPoints,
      };
    }),
  );
  const images = Object.fromEntries(
    tasks.flatMap((task) => {
      const cover = task.assets.find((asset) => mediaKind(asset) === 'image');
      return task.assets.flatMap((asset) => {
        const thumbnail = mediaKind(asset) === 'image' ? asset : cover;
        return thumbnail ? [[asset.id, assetUrl(thumbnail.id, true)]] : [];
      });
    }),
  );
  const project = (k: string) => spaceOf(k)?.kind === 'project';
  const money = (
    k: string,
    id: string | undefined,
    field: 'available' | 'frozen' | 'settled' | 'locked',
  ) => spaceOf(k)?.members[id ?? '']?.[field] ?? '0';
  const pool = (k: string) => {
    const v = spaceOf(k)?.view;
    return (
      v?.poolAvailablePoints ??
      String(
        BigInt(v?.budgetPoints ?? 0) - BigInt(v?.settledPoints ?? 0) - BigInt(v?.frozenPoints ?? 0),
      )
    );
  };
  const spaceTitle = (k: string) => spaceOf(k)?.title ?? k;
  const spaceCode = (k: string) => {
    const sp = spaceOf(k);
    if (!sp) return esc(data.ledger.find((l) => l.spaceId === k)?.spaceName || c.spaces);
    if (ui.page === 'ledger') return esc(sp.title);
    return esc(
      (sp.kind === 'project' ? c.project : c.course) + ' · ' + (sp.closed ? c.archived : c.active),
    );
  };
  const nameOf = (id: string) =>
    id === 'SYSTEM'
      ? c.systemActor
      : id === user.userId
        ? user.displayName
        : (spaces.find(([, sp]) => sp.members[id])?.[1].members[id]?.name ?? id);
  const pending = spaces
    .filter(([, sp]) => !sp.closed)
    .flatMap(([k, sp]) =>
      sp.assignments
        .filter(
          (a) =>
            data.items.find((s) => s.id === k)?.assignments.find((x) => x.id === a.id)?.isOpen &&
            !works.some(
              (w) => w.space === k && tasks.find((t) => t.id === w.task)?.assignmentId === a.id,
            ),
        )
        .map((a) => ({ k, a })),
    );
  const optionsSpace = (all = false): [string, string][] => [
    ...(all ? [['all', c.allSpaces] as [string, string]] : []),
    ...spaces.map(([k, sp]): [string, string] => [k, sp.title]),
  ];
  const eventLabel = (code: string) => copyLabel(c.ledgerEvents, code, c.otherLedgerEvent);
  const logs = data.ledger.map((l) => ({
    ...l,
    seq: l.id,
    time: l.createdAt,
    space: l.spaceId,
    task: l.taskId,
    actor: l.actorId,
    event: eventLabel(l.eventType),
    actorLabel:
      l.actorId === 'SYSTEM' || student || nameOf(l.actorId) === l.actorId
        ? nameOf(l.actorId)
        : nameOf(l.actorId) + ' · ' + l.actorId,
    note: copyLabel(ledgerReasons.get(l.eventType) ?? {}, l.reason, l.reason),
  }));
  const filtered = () => {
    const q = ledgerFilters(ui);
    const filtered = logs.filter(
      (l) =>
        (!q.spaceId || l.space === q.spaceId) &&
        (!q.actorId || l.actor === q.actorId) &&
        (!q.eventType || l.eventType === q.eventType) &&
        (!q.q ||
          [l.task, l.event, l.eventType, l.note, l.reason, l.studentNumber, l.spaceName, l.actor]
            .join(' ')
            .toLowerCase()
            .includes(q.q.toLowerCase())),
    );
    if (q.sort && q.sort !== 'time_desc') {
      const field = q.sort.startsWith('amount') ? 'signedPoints' : 'consumedPoints',
        dir = q.sort.endsWith('asc') ? 1 : -1;
      filtered.sort((a, b) => dir * (a[field] - b[field]));
    }
    return filtered;
  };
  const area = (id: string, value: string, rows = 3) =>
    '<textarea id="' +
    esc(id) +
    '" rows="' +
    rows +
    '" maxlength="8000">' +
    esc(value) +
    '</textarea>';
  const limits = data.budget;
  const reached = (percent: number) =>
    !!limits &&
    BigInt(limits.exposurePoints) * 100n >= BigInt(limits.totalPoolPoints) * BigInt(percent);
  const thresholds = {
    yellowAlertPercent:
      data.semesterPolicy?.warningPercent ?? SEMESTER_BUDGET_DEFAULTS.yellowAlertPercent,
    orangeAlertPercent:
      data.semesterPolicy?.criticalPercent ?? SEMESTER_BUDGET_DEFAULTS.orangeAlertPercent,
    circuitBreakerPercent:
      data.semesterPolicy?.stopPercent ?? SEMESTER_BUDGET_DEFAULTS.circuitBreakerPercent,
  };
  const waterLevel = reached(thresholds.circuitBreakerPercent)
    ? 'hard'
    : reached(thresholds.orangeAlertPercent)
      ? 'orange'
      : reached(thresholds.yellowAlertPercent)
        ? 'yellow'
        : 'ok';
  const stateBadge = (label: string) => v.badge(label, 'neutral');
  const titlePage = (p: Page) =>
    p === 'home'
      ? student
        ? c.studentHome
        : admin
          ? c.adminHome
          : ta
            ? c.taHome
            : c.manager
      : menuLabels[p];
  const v = createViews({
    ui: { ...ui, user: user.userId },
    db: { free: limits?.regularAvailPoints ?? 0, reserve: limits?.reserveAvailPoints ?? 0, tasks },
    esc,
    fmt: formatPoints,
    isStudent: () => student,
    isAdmin: () => admin,
    isOps: () => false,
    mayCreate: () => teacher,
    demoSpace: () => false,
    canWrite: (k: string) => !!spaceOf(k)?.canManage,
    spaces: () => spaces,
    spaceOf,
    project,
    spaceTitle,
    spaceCode,
    spaceMedia: (k: string) =>
      tasks
        .find((t) => t.space === k && t.assets.some((a) => images[a.id]))
        ?.assets.map((a) => images[a.id])
        .find(Boolean) ?? '',
    used: (k: string, id?: string) =>
      id ? money(k, id, 'settled') : (spaceOf(k)?.view.settledPoints ?? '0'),
    frozen: (k: string, id?: string) =>
      id ? money(k, id, 'frozen') : (spaceOf(k)?.view.frozenPoints ?? '0'),
    locked: (k: string, id: string) => money(k, id, 'locked'),
    available: (k: string, id: string) => money(k, id, 'available'),
    pool,
    stateBadge,
    pendingWorks: () => works.filter((w) => w.statusCode === 'PENDING'),
    pendingAssignments: () => (student ? pending : []),
    mineTasks: () =>
      admin ? data.items.map((s) => ({ frozenPoints: s.view.frozenPoints ?? '0' })) : tasks,
    visibleWorks: () => works,
    held: (r: CampusRun) => r.frozenPoints,
    total: (values: (number | string)[]) => values.reduce<bigint>((a, b) => a + BigInt(b), 0n),
    titlePage,
    nameOf,
    lookupT: (id: string) => tasks.find((t) => t.id === id),
    ART: images,
    optionsSpace,
    area,
    STUDIO_MODS: modules,
    CAMERAS: Object.values(c.cameraOptions),
    RATIOS: ['16:9', '9:16', '1:1'],
    titles: [c.concept, c.material, c.film],
    sampleShots: [0, 1, 2, 3].map(() => ['', '', '']),
    studioPreview: () => {
      const n = s?.runs
          .filter((r) => r.assignmentId === ui.asgn)
          .flatMap((r) => r.nodes)
          .find((n) => n.stepIndex === ui.previewStep && n.assets.length),
        a = n?.assets[0];
      return {
        src: a && mediaKind(a) === 'image' ? assetUrl(a.id, true) : '',
        caption: a ? c.ready : c.queued,
      };
    },
    gatewayBadge: () =>
      v.badge(
        limits?.isPausedByAdmin ? c.manualState : c.waterStatus[waterLevel],
        waterLevel === 'hard' || limits?.isPausedByAdmin
          ? 'err'
          : waterLevel === 'ok'
            ? 'good'
            : 'warn',
      ),
    validLedger: () => logs,
    filteredLedger: filtered,
    ledgerEventOptions: () => [
      ['all', c.allEvents],
      ...Array.from(new Set(logs.map((l) => l.eventType)), (code) => [code, eventLabel(code)]),
    ],
    dtime: (d: string) => new Date(d).toLocaleString('zh-CN', { timeZone: CAMPUS_TIME_ZONE }),
    ledgerAmount: (l: (typeof logs)[number]) => l.signedPoints,
    consumed: (l: (typeof logs)[number]) => l.consumedPoints,
  });
  const { heading, card, btn, field, sel, inp, badge, metrics, empty, row, actions } = v;
  const spaceSelect = () => field(c.selectSpace, sel('spacePick', optionsSpace(), ui.k));
  const termSelect = () =>
    field(
      c.semester,
      sel(
        'termPick',
        data.terms.map((t) => [t.id, t.termCode]),
        data.semesterId,
      ),
    );
  const filters = (html: string) => '<div class="filters">' + html + '</div>';
  const blank = () => empty(c.noSpace);
  function budget() {
    if (!limits) return heading(c.wallet, btn(c.newSemester, 'createSemester')) + empty(c.empty);
    const pct =
      BigInt(limits.totalPoolPoints) > 0n
        ? Number((BigInt(limits.exposurePoints) * 10000n) / BigInt(limits.totalPoolPoints)) / 100
        : 0;
    const meter =
      '<div class="meter-panel ' +
      waterLevel +
      '"><strong class="big-number">' +
      pct.toFixed(2) +
      '%</strong><div class="waterline" role="meter" aria-label="' +
      esc(c.water) +
      '" aria-valuenow="' +
      pct +
      '" aria-valuemin="0" aria-valuemax="100" aria-valuetext="' +
      esc(pct.toFixed(2) + '% · ' + c.waterStatus[waterLevel]) +
      '"><i style="width:' +
      Math.min(100, pct) +
      '%"></i></div><div class="water-key"><span>' +
      esc(c.waterStatus[waterLevel]) +
      '</span></div></div>';
    const catalog =
      '<div class="price-matrix">' +
      categories
        .map(
          (cat, i) =>
            '<div class="price-col"><h3>' +
            esc([c.image, c.video, c.audio][i]) +
            '</h3>' +
            MODEL_CATALOG.filter((m) => m.category === cat)
              .map(
                (m) =>
                  '<div class="price-item"><div class="price-item-top"><strong>' +
                  esc(m.name) +
                  '</strong><span class="amount">' +
                  formatPoints(m.points) +
                  ' ' +
                  esc(c.pay) +
                  '</span></div><small>' +
                  esc(m.unit) +
                  ' · ' +
                  esc(m.tier) +
                  '</small></div>',
              )
              .join('') +
            '</div>',
        )
        .join('') +
      '</div>';
    const payments = s
      ? card(
          c.fundTitle,
          spaceSelect() +
            field(
              c.source,
              sel(
                'fundtype',
                [
                  ['REGULAR', c.regular],
                  ['RESERVE', c.reserve],
                ],
                'REGULAR',
              ),
            ) +
            field(c.amount, inp('fundamt', '', 'number', 'min="1" required')) +
            field(c.approval, inp('proof')) +
            actions(btn(c.fund, 'fund', s.id, 'btn', s.status === 'ARCHIVED')),
        ) +
        card(
          c.archive,
          row(s.name, s.status === 'ARCHIVED' ? c.archived : c.active) +
            metrics([
              [c.available, pool(s.id)],
              [c.frozen, s.view.frozenPoints ?? '0'],
            ]) +
            btn(c.archive, 'archive', s.id, 'ghost', s.status === 'ARCHIVED'),
        )
      : blank();
    const policyEditable = Boolean(data.semesterPolicy && !data.semesterPolicyUnavailable);
    return (
      heading(
        c.wallet,
        btn(c.newSemester, 'createSemester') +
          (policyEditable ? btn(c.editSemesterPolicy, 'editPolicy', '', 'ghost') : '') +
          btn(c.export, 'export', '', 'ghost'),
      ) +
      filters(termSelect()) +
      v.stats(
        v.stat('school', c.budgetTotal, limits.totalPoolPoints, limits.termCode),
        v.stat('wallet', c.budgetFree, limits.regularAvailPoints, c.regular),
        v.stat('layers', c.budgetReserve, limits.reserveAvailPoints, c.reserve),
        v.stat('activity', c.exposure, limits.exposurePoints, c.water),
      ) +
      '<div class="pane-scroll budget-panes">' +
      card(
        c.water,
        meter +
          row(c.hard, c.fundHelp) +
          actions(
            btn(limits.isPausedByAdmin ? c.resume : c.pause, 'gateway', '', 'ghost'),
            policyEditable ? btn(c.editSemesterPolicy, 'editPolicy', '', 'ghost') : '',
          ),
        policyEditable && data.semesterPolicy
          ? badge(
              formatCopy(c.policyVersionTag, { version: data.semesterPolicy.version }),
              'neutral',
            )
          : '',
      ) +
      '<div class="grid equal">' +
      payments +
      '</div>' +
      (s ? supplements(s) : '') +
      card(c.catalog, catalog, badge(c.pointRate), 'listcard') +
      '</div>'
    );
  }
  function supplements(space: Space) {
    return card(
      c.supplements,
      space.supplements
        .map((m) => {
          const reasonNote = m.rejectionReason?.trim() || m.decisionReason?.trim() || '';
          const statusTone =
            m.status === 'APPROVED' ? 'good' : m.status === 'REJECTED' ? 'err' : 'warn';
          const subtitle =
            formatPoints(m.requestedPoints) +
            ' · ' +
            c.pendingStatus[m.status] +
            (reasonNote ? ' · ' + reasonNote : '');
          const end =
            admin && m.status === 'PENDING'
              ? actions(
                  badge(c.pendingStatus.PENDING, 'warn'),
                  btn(c.approve, 'approve', m.id, 'ghost small'),
                  btn(c.rejectSupplement, 'rejectSupplement', m.id, 'textbtn small danger-text'),
                )
              : badge(c.pendingStatus[m.status], statusTone);
          return row(m.evidence, subtitle, end);
        })
        .join('') || empty(c.empty),
      !admin && (ta || space.canManage) && space.status === 'ACTIVE'
        ? btn(c.register, 'memo', space.id, 'ghost small')
        : '',
    );
  }
  function assistantsCard(space: Space) {
    if (!teacher || !space.canManage || space.assistantsUnavailable) return '';
    return card(
      c.assistantsTitle,
      space.assistants
        .map((a) =>
          row(
            a.displayName,
            a.account,
            btn(c.removeAssistant, 'removeAssistant', a.id, 'textbtn small danger-text'),
          ),
        )
        .join('') || empty(c.emptyAssistants),
      btn(c.addAssistant, 'addAssistant', space.id, 'ghost small'),
    );
  }
  function members() {
    if (!s) return heading(c.members) + blank();
    let roster = ta
      ? card(
          c.member,
          s.roster
            .map((m) => row(m.displayName, m.status === 'ACTIVE' ? c.onRoster : c.exited))
            .join('') || empty(c.emptyRoster),
        )
      : v.memberList(s.id);
    if (!ta && s.type === 'PROJECT') {
      const count = Object.keys(spaceOf(s.id)?.members ?? {}).length;
      roster = roster
        .replace(
          /<button\b[^>]*data-a="import"[^>]*>[\s\S]*?<\/button>/g,
          badge(count + ' ' + COPY.prototype['\u4eba'], 'neutral'),
        )
        .replace(
          esc(
            COPY.prototype[
              '\u540d\u518c\u4e3a\u7a7a\u3002\u5bfc\u5165\u540e\u5373\u53ef\u4e3a\u5b66\u751f\u8bbe\u7f6e\u989d\u5ea6\u3002'
            ],
          ),
          esc(c.emptyProjectMembers),
        );
    }
    return (
      heading(c.members, spaceSelect()) +
      (!ta
        ? metrics([
            [c.fullBudget, s.view.budgetPoints ?? '0'],
            [c.available, s.view.poolAvailablePoints ?? s.view.unallocatedPoints ?? '0'],
            [c.frozen, s.view.frozenPoints ?? '0'],
          ])
        : '') +
      (teacher && s.canManage && !s.groupsUnavailable
        ? '<p class="scope-note">' + esc(c.groupNoSeparateWallet) + '</p>'
        : '') +
      roster +
      assistantsCard(s) +
      supplements(s) +
      (teacher && s.canManage ? '<div id="space-admission-host"></div>' : '')
    );
  }
  function progressFor(space: Space) {
    const selected = space.assignments.find((a) => a.id === ui.monitor) ?? space.assignments[0];
    if (!selected) return;
    const submissions = new Map<string, Space['submissions'][number]>();
    const latest = new Map<string, CampusRun>();
    const byId = new Map<string, CampusRun>();
    // The API returns newest first. Each student contributes at most one
    // submission and its own delivery, even when a later run is visible.
    for (const work of space.submissions)
      if (work.assignmentId === selected.id && !submissions.has(work.studentId))
        submissions.set(work.studentId, work);
    for (const run of space.runs) {
      if (run.assignmentId !== selected.id) continue;
      byId.set(run.id, run);
      if (!latest.has(run.studentId)) latest.set(run.studentId, run);
    }
    const counts = { all: 0, none: 0, active: 0, ready: 0, issue: 0, pending: 0, graded: 0 };
    const roster = new Map(
      (space.view.members ?? [])
        .filter((m) => m.status === space.status || m.status === 'PENDING_EXIT')
        .map((m) => [m.userId, m]),
    );
    const rows = Array.from(roster.values(), (m) => {
      const work = submissions.get(m.userId);
      const run = work
        ? work.workflowRunId
          ? byId.get(work.workflowRunId)
          : undefined
        : latest.get(m.userId);
      const group = work
        ? work.review
          ? 'graded'
          : 'pending'
        : !run
          ? 'none'
          : run.status === 'SUCCEEDED'
            ? 'ready'
            : ['QUEUED', 'RUNNING', 'TRANSFERRING'].includes(run.status)
              ? 'active'
              : 'issue';
      counts[group]++;
      counts.all++;
      return { m, work, run, group };
    });
    return { selected, rows, counts };
  }
  function classProgressRows(space: Space, progress = progressFor(space)) {
    if (!progress) return '';
    const filterTerm = ui.studentFilter.trim().toLowerCase();
    const rows = progress.rows
      .filter(
        ({ m, group }) =>
          (ui.progressFilter === 'all' || ui.progressFilter === group) &&
          (m.displayName + ' ' + (m.studentNumber ?? '')).toLowerCase().includes(filterTerm),
      )
      .map(({ m, work, run, group }) => {
        const delivery = run?.nodes.flatMap((n) => n.assets).at(-1);
        const status = work?.review
          ? formatCopy(c.graded, { score: work.review.score })
          : work
            ? c.submitted
            : run
              ? c.runStatus[run.status]
              : c.notStarted;
        const number = sanitizePublicIdentifier(m.studentNumber, c.absent);
        return row(
          m.displayName,
          m.status === 'PENDING_EXIT' ? number + ' · ' + c.pendingExit : number,
          actions(
            badge(
              group === 'ready' ? c.progressGroups.ready : status,
              work?.review ? 'good' : group === 'issue' ? 'warn' : 'neutral',
            ),
            run ? btn(c.task, 'task', run.id, 'ghost small') : '',
            delivery ? btn(c.viewResult, 'asset', delivery.id, 'ghost small') : '',
            work ? btn(c.reviewNote, 'work', work.id, 'ghost small') : '',
          ),
        );
      });
    return rows.join('') || empty(progress.counts.all ? c.progressEmpty : c.emptyRoster);
  }
  function classProgress(space: Space) {
    const progress = progressFor(space);
    if (!progress) return '';
    const { selected, counts } = progress;
    const summaryText = formatCopy(c.progressSummary, {
      total: counts.all,
      submitted: counts.pending + counts.graded,
      graded: counts.graded,
    });
    const groups = (Object.keys(counts) as (keyof typeof counts)[])
      .map(
        (key) =>
          '<button type="button" class="ghost small" data-a="progressFilter" data-v="' +
          key +
          '" aria-pressed="' +
          (ui.progressFilter === key) +
          '">' +
          esc(c.progressGroups[key]) +
          ' <strong>' +
          counts[key] +
          '</strong></button>',
      )
      .join('');
    return card(
      c.classProgress,
      filters(
        field(
          c.selectAssignment,
          sel(
            'monitor',
            space.assignments.map((a) => [a.id, a.title]),
            selected.id,
          ),
        ) +
          field(
            c.filterStudent,
            inp(
              'studentFilter',
              ui.studentFilter,
              'search',
              'placeholder="' + esc(c.filterStudentPlaceholder) + '"',
            ),
          ),
      ) +
        '<div class="progress-groups" role="group" aria-label="' +
        esc(c.classProgress) +
        '">' +
        groups +
        '</div><p class="scope-note">' +
        esc(c.visibilityScope) +
        '</p><div id="classProgressList">' +
        classProgressRows(space, progress) +
        '</div>',
      badge(summaryText, 'neutral'),
      'class-progress',
    );
  }
  function gallery() {
    const g = c.galleryTools;
    const now = Date.now();
    const expiry = (until?: string) => {
      const left = Date.parse(until ?? '') - now;
      return !Number.isFinite(left)
        ? 'unknown'
        : left <= 0
          ? 'expired'
          : left <= 7 * 86400000
            ? 'soon'
            : 'later';
    };
    const kinds: Record<string, string> = { image: c.image, audio: c.audio, video: c.video };
    const all = records.flatMap((r) =>
      assets(r).map(({ asset, model }) => ({
        asset,
        model,
        r,
        kind: mediaKind(asset) ?? '',
        period: expiry(asset.retainUntil),
      })),
    );
    const selected = all.filter((x) => ui.gallerySelection.has(x.asset.id));
    const scoped = (ui.gallerySelected ? selected : all).filter(
      ({ r, kind }) =>
        (ui.gallerySpace === 'all' || r.space === ui.gallerySpace) &&
        (ui.galleryType === 'all' || kind === ui.galleryType),
    );
    const visible = scoped.filter(
      (x) => ui.galleryExpiry === 'all' || x.period === ui.galleryExpiry,
    );
    const periods = ['all', 'soon', 'expired', 'later', 'unknown'] as const;
    const chips = periods
      .map((period) => {
        const count =
          period === 'all' ? scoped.length : scoped.filter((x) => x.period === period).length;
        if (period === 'unknown' && !count && ui.galleryExpiry !== period) return '';
        return (
          '<button class="ghost small" type="button" data-a="galleryExpiry" data-v="' +
          period +
          '" aria-pressed="' +
          (ui.galleryExpiry === period) +
          '">' +
          esc(g[period]) +
          ' <strong>' +
          count +
          '</strong></button>'
        );
      })
      .join('');
    const toolbar =
      filters(
        field(c.selectSpace, sel('gallerySpace', optionsSpace(true), ui.gallerySpace)) +
          field(
            g.media,
            sel('galleryType', [['all', c.all], ...Object.entries(kinds)], ui.galleryType),
          ),
      ) +
      '<div class="gallery-periods" role="group" aria-label="' +
      esc(g.period) +
      '">' +
      chips +
      btn(g.reset, 'galleryReset', '', 'ghost small') +
      '</div>';
    const tiles = visible
      .map(({ asset, model, r, kind, period }) => {
        const sp = data.items.find((item) => item.id === r.space);
        const task = sp?.assignments.find((a) => a.id === r.assignmentId);
        const ext = asset.contentType.split('/')[1];
        const name =
          asset.id + '.' + (!kind ? 'bin' : ext === 'jpeg' ? 'jpg' : ext === 'mpeg' ? 'mp3' : ext);
        const label = (kinds[kind] ?? c.delivery) + ' · ' + modelName(model);
        return (
          '<article class="worktile" data-asset="' +
          esc(asset.id) +
          '">' +
          (kind === 'image' ? media(asset, label) : '') +
          '<div>' +
          v.textCell(label, [spaceTitle(r.space), task?.title].filter(Boolean).join(' · ')) +
          '<div class="gallery-metadata">' +
          (asset.createdAt ? esc(formatDueAt(asset.createdAt)) + ' · ' : '') +
          esc(asset.byteLength) +
          ' B</div>' +
          (period === 'unknown'
            ? badge(g.unknown)
            : '<div class="gallery-expiry">' +
              esc(c.boards.retain + ' ' + formatDueAt(asset.retainUntil)) +
              '</div>') +
          (period === 'expired' || period === 'soon' ? badge(c.boards[period], 'warn') : '') +
          actions(
            runSubmitted(sp, r.id) ? badge(c.submittedWorkBadge, 'good') : '',
            canSubmitManual(sp, r)
              ? btn(c.submitWork, 'submitWork', r.space + '|' + r.id, 'btn small')
              : '',
            btn(c.preview, 'asset', asset.id, 'ghost small'),
            '<a class="ghost small" href="' +
              esc(assetUrl(asset.id)) +
              '" download="' +
              esc(name) +
              '">' +
              esc(c.download) +
              '</a>',
            '<label class="check-option"><input type="checkbox" data-gallery-id="' +
              esc(asset.id) +
              '" ' +
              (ui.gallerySelection.has(asset.id) ? 'checked' : '') +
              '>' +
              esc(g.add) +
              '</label>',
          ) +
          '</div></article>'
        );
      })
      .join('');
    return (
      heading(
        c.gallery,
        actions(
          btn(
            ui.gallerySelected ? g.back : g.selected + ' (' + selected.length + ')',
            'gallerySelected',
            '',
            'btn small',
            !selected.length && !ui.gallerySelected,
          ),
          selected.length ? btn(g.clear, 'galleryClear', '', 'ghost small') : '',
        ),
      ) +
      card(
        ui.gallerySelected ? g.selected : c.artifacts,
        toolbar +
          '<div class="works">' +
          (tiles || empty(!all.length ? c.noRuns : g.empty)) +
          '</div>',
      )
    );
  }
  function detail() {
    if (!s) return blank();
    const myGroup = student
      ? (s.groups.find((g) => g.userId === user.userId)?.groupName ?? null)
      : null;
    return (
      heading(
        s.name,
        (teacher && s.canManage
          ? btn(c.exportProgressCsv, 'exportProgress', s.id, 'ghost small')
          : '') +
          (s.canManage
            ? btn(c.spaceDaily, 'dailyLimit', s.id, 'ghost small') +
              btn(c.renameSpace, 'renameSpace', s.id, 'ghost small')
            : '') +
          btn(c.spaces, 'nav', 'spaces', 'ghost'),
      ) +
      '<div class="grid equal">' +
      card(
        c.detail,
        row(c.owner, s.ownerName ?? c.absent) +
          row(c.kind, s.type === 'COURSE' ? c.course : c.project) +
          (s.view.dailyRunLimit ? row(c.spaceDaily, String(s.view.dailyRunLimit)) : '') +
          (student && !s.groupsUnavailable ? row(c.myGroup, myGroup || c.ungrouped) : ''),
        badge(s.status === 'ACTIVE' ? c.active : c.archived),
      ) +
      card(
        student ? c.myWallet : c.members,
        student
          ? metrics([
              [c.available, s.view.myAvailablePoints ?? '0'],
              [c.frozen, s.view.myTaskFrozenPoints ?? '0'],
              [c.settled, s.view.mySettledPoints ?? '0'],
              [c.adminHold, s.view.myAdminFrozenPoints ?? '0'],
            ]) +
              (s.type === 'PROJECT'
                ? row(c.cap, formatPoints(s.view.myLimitPoints)) +
                  row(c.projectBalance, formatPoints(s.view.poolAvailablePoints))
                : '')
          : btn(c.members, 'nav', 'members', 'ghost'),
      ) +
      '</div>' +
      ((student || (teacher && s.canManage)) && s.status === 'ACTIVE'
        ? btn(c.boards.history, 'teachingSnapshots', s.id, 'ghost small')
        : '') +
      (teacher ? classProgress(s) : '') +
      card(
        c.assignment,
        '<div class="asgn-list">' +
          (s.assignments
            .map((a) => {
              const overdue = a.isOpen && isPastDue(a.dueAt);
              const reqText = a.requirements?.trim() ?? '';
              const stageText = a.stage?.trim() ?? '';
              const limitBadges = formatAssignmentLimitBadges(a);
              return (
                '<div class="asgn-card"><div class="asgn-main"><h3>' +
                esc(a.title) +
                '</h3>' +
                (reqText ? '<p class="asgn-req">' + esc(reqText) + '</p>' : '') +
                '<div class="asgn-meta">' +
                badge(c.mode[a.billingUnit]) +
                badge(a.isOpen ? c.open : c.closed, a.isOpen ? 'good' : 'neutral') +
                (a.manualSubmission ? badge(c.manualSubmissionBadge, 'live') : '') +
                (a.groupWork ? badge(c.groupWorkBadge, 'live') : '') +
                (stageText ? badge(c.stageTag + ' · ' + stageText, 'live') : '') +
                badge(c.dueAt + ' · ' + formatDueAt(a.dueAt), overdue ? 'warn' : 'neutral') +
                badge(
                  formatCopy(c.allowedModelsSummary, { count: a.allowedModelIds.length }),
                  'neutral',
                ) +
                limitBadges.map((label) => badge(label, 'neutral')).join('') +
                '</div></div><div class="actions asgn-actions">' +
                btn(c.viewAssignment, 'viewAssignment', a.id, 'ghost small') +
                (s.canManage
                  ? btn(c.editAssignment, 'editAssignment', a.id, 'ghost small') +
                    btn(
                      a.isOpen ? c.closeAssignment : c.openAssignment,
                      'toggleAssignmentOpen',
                      a.id,
                      'ghost small',
                    )
                  : '') +
                (!ta && !admin
                  ? btn(
                      student ? c.launch : c.viewStudio,
                      'launch',
                      a.id,
                      'btn small',
                      !assignmentOpen(s, a.id),
                    )
                  : '') +
                '</div></div>'
              );
            })
            .join('') || empty(c.noAssignment)) +
          '</div>',
        s.canManage ? btn(c.publish, 'publish') : '',
      ) +
      (student && s.status === 'ACTIVE' ? btn(c.sharedWorks, 'sharedWorks', s.id, 'ghost') : '') +
      (teacher && s.canManage ? '<div id="space-admission-host"></div>' : '') +
      ((teacher && s.canManage) || student ? '<div id="space-teams-host"></div>' : '')
    );
  }
  const assets = (r: CampusRun) =>
    r.nodes.flatMap((n) => n.assets.map((a) => ({ asset: a, model: n.modelId })));
  const modelName = (id: string) => MODEL_CATALOG.find((m) => m.id === id)?.name ?? id;
  function runSubmitted(space: Space | undefined, runId: string) {
    return Boolean(space?.submissions.some((sub) => sub.workflowRunId === runId));
  }
  function canSubmitManual(space: Space | undefined, r: CampusRun) {
    if (!space) return false;
    return canManuallySubmitRun({
      role: user.role,
      userId: user.userId,
      spaceStatus: space.status,
      assignment: space.assignments.find((a) => a.id === r.assignmentId),
      run: r,
      submissions: space.submissions,
    });
  }
  function taskView(r: (typeof records)[number]) {
    const delivered = assets(r);
    const waiting = ['QUEUED', 'RUNNING', 'TRANSFERRING'].includes(r.status);
    const deliveryState = waiting
      ? c.queued
      : r.status === 'UNKNOWN_TIMEOUT'
        ? c.runStatus.UNKNOWN_TIMEOUT
        : c.noRuns;
    const spaceOfRun = data.items.find((sp) => sp.id === r.space) ?? s;
    const asgnTitle =
      spaceOfRun?.assignments.find((a) => a.id === r.assignmentId)?.title ?? c.assignment;
    const canCreate = student && assignmentOpen(spaceOfRun, r.assignmentId);
    const canManual = canSubmitManual(spaceOfRun, r);
    const isSubmitted = runSubmitted(spaceOfRun, r.id);
    const nodeRows = r.nodes
      .map((n) =>
        row(
          '#' + (n.stepIndex + 1) + ' · ' + modelName(n.modelId),
          copyLabel(c.runStatus, n.status, n.status),
          badge(String(n.assets.length), n.assets.length ? 'good' : 'neutral'),
        ),
      )
      .join('');
    return (
      heading(c.task, btn(c.tasks, 'nav', 'tasks', 'ghost')) +
      '<div class="grid equal">' +
      card(
        spaceTitle(r.space),
        row(c.assignment, asgnTitle) +
          row(COPY.csvColumns.taskId, r.id) +
          (teacher ? row(c.studentLabel, nameOf(r.studentId)) : '') +
          row(
            c.createdAt,
            new Date(r.enqueuedAt).toLocaleString('zh-CN', { timeZone: CAMPUS_TIME_ZONE }),
          ) +
          '<div data-order-status="' +
          esc(r.status) +
          '">' +
          row(c.status, c.runStatus[r.status]) +
          '</div>' +
          metrics([
            [c.frozen, r.frozenPoints],
            [c.settled, r.settledPoints],
          ]) +
          row(c.prompt, r.prompt) +
          actions(
            canManual && spaceOfRun
              ? btn(c.submitWork, 'submitWork', spaceOfRun.id + '|' + r.id)
              : '',
            student && r.status === 'QUEUED' ? btn(c.cancelRun, 'cancelRun', r.id, 'ghost') : '',
            canCreate && r.status === 'PARTIAL_SUCCEEDED' ? btn(c.retry, 'retryRun', r.id) : '',
            canCreate ? btn(c.useAgain, 'useAgain', r.id, 'ghost') : '',
          ),
        isSubmitted ? badge(c.submittedWorkBadge, 'good') : '',
      ) +
      '<div class="pane-scroll">' +
      card(
        c.artifacts,
        delivered
          .map(({ asset, model }) =>
            row(
              modelName(model),
              formatPoints(asset.byteLength) + ' B',
              actions(
                btn(c.preview, 'asset', asset.id, 'ghost small'),
                '<a class="ghost small" href="' +
                  esc(assetUrl(asset.id)) +
                  '" download>' +
                  esc(c.download) +
                  '</a>',
              ),
            ),
          )
          .join('') || empty(deliveryState),
      ) +
      card(c.nodeProgress, nodeRows || empty(c.runStatus[r.status])) +
      '</div>' +
      '</div>'
    );
  }
  function filteredAccounts() {
    const query = ui.accountQuery.trim().toLowerCase();
    return data.accounts.filter((item) => {
      if (ui.accountRoleFilter !== 'all' && item.role !== ui.accountRoleFilter) return false;
      const isDisabled = item.status !== 'ACTIVE';
      if (ui.accountStatusFilter === 'ACTIVE' && isDisabled) return false;
      if (ui.accountStatusFilter === 'DISABLED' && !isDisabled) return false;
      if (
        query &&
        !(sanitizePublicIdentifier(item.account) + ' ' + item.displayName)
          .toLowerCase()
          .includes(query)
      ) {
        return false;
      }
      return true;
    });
  }
  function accountsTable() {
    const list = filteredAccounts();
    const rows = list.map((item) => {
      const isDisabled = item.status !== 'ACTIVE';
      const isSelf = item.id === user.userId;
      const safeAccount = sanitizePublicIdentifier(item.account, c.absent);
      const actionCell = isSelf
        ? badge(c.currentAccount, 'neutral')
        : item.role === 'PLATFORM_OPS'
          ? badge(c.readonly, 'neutral')
          : btn(
              isDisabled ? c.enableAccount : c.disableAccount,
              'toggleAccount',
              item.id,
              'ghost small',
            );
      return [
        '<span class="spacecode">' + esc(safeAccount) + '</span>',
        '<strong>' + esc(item.displayName) + '</strong>',
        badge(copyLabel(COPY.roles, item.role, item.role), 'neutral'),
        badge(isDisabled ? c.accountDisabled : c.accountActive, isDisabled ? 'err' : 'good'),
        actionCell +
          (item.role === 'STUDENT' && item.verified && !isDisabled
            ? btn(c.correctName, 'correctName', item.id, 'ghost small')
            : ''),
      ];
    });
    return {
      count: list.length,
      html: v.table(
        [c.accountName, c.accountDisplayName, c.accountRole, c.accountStatus, c.operation],
        rows,
        c.emptyAccounts,
      ),
    };
  }
  function accountsPage() {
    if (!admin) return heading(c.accounts) + empty(COPY.errors.api.FORBIDDEN);
    if (data.accountsUnavailable) {
      return (
        heading(c.accounts, btn(c.refresh, 'refresh', '', 'ghost')) +
        card(c.accounts, empty(c.accountsUnavailable))
      );
    }
    const activeCount = data.accounts.filter((a) => a.status === 'ACTIVE').length;
    const disabledCount = data.accounts.length - activeCount;
    const tableState = accountsTable();
    return (
      heading(c.accounts, btn(c.createAccount, 'createAccount')) +
      v.stats(
        v.stat('people', c.accountsTotal, data.accounts.length, c.school),
        v.stat('check', c.accountsActiveCount, activeCount, c.accountActive),
        v.stat('lock', c.accountsDisabledCount, disabledCount, c.accountDisabled),
        v.stat('school', c.spaces, data.items.length, c.active),
      ) +
      card(
        c.accounts,
        filters(
          field(
            c.accountRole,
            sel(
              'accountRoleFilter',
              [
                ['all', c.allRoles],
                ['STUDENT', COPY.roles.STUDENT],
                ['TEACHER', COPY.roles.TEACHER],
                ['TA', COPY.roles.TA],
                ['SCHOOL_ADMIN', COPY.roles.SCHOOL_ADMIN],
              ],
              ui.accountRoleFilter,
            ),
          ) +
            field(
              c.accountStatus,
              sel(
                'accountStatusFilter',
                [
                  ['all', c.allStatuses],
                  ['ACTIVE', c.accountActive],
                  ['DISABLED', c.accountDisabled],
                ],
                ui.accountStatusFilter,
              ),
            ) +
            field(
              c.search,
              inp(
                'accountSearch',
                ui.accountQuery,
                'search',
                'placeholder="' + esc(c.accountSearchPlaceholder) + '"',
              ),
            ),
        ) +
          '<div id="accountsTableWrap">' +
          tableState.html +
          '</div>',
        '<span class="muted" id="accountsCount">' + tableState.count + '</span>',
      )
    );
  }
  function brandPage() {
    if (!admin) return heading(c.brandPage) + empty(COPY.errors.api.FORBIDDEN);
    const brand = loadBrandConfig();
    const customized = isBrandCustomized(brand);
    const effectiveSchool = brand.schoolName || user.tenantName;
    const effectiveProduct = brand.productName || COPY.brand.product;
    const previewLogo = brand.logoUrl
      ? '<img class="brand-preview-logo" src="' +
        esc(brand.logoUrl) +
        '" alt="' +
        esc(effectiveSchool) +
        '">'
      : '<span class="brand-mark" aria-hidden="true"><i></i><i></i><i></i></span>';
    const previewBg = brand.backgroundUrl
      ? '<div class="brand-bg-preview" style="background-image:url(\'' +
        esc(brand.backgroundUrl) +
        '\')"></div>'
      : '<div class="brand-bg-preview default-bg"></div>';
    return (
      heading(
        c.brandPage,
        badge(
          customized ? c.brandCustomized : c.brandDefaultState,
          customized ? 'live' : 'neutral',
        ) + btn(c.brandReset, 'resetBrand', '', 'ghost'),
      ) +
      '<div class="grid equal">' +
      card(
        c.brandPreview,
        '<div class="brand-preview-card">' +
          previewBg +
          '<div class="brand-preview-bar">' +
          previewLogo +
          '<div class="brand-preview-titles"><strong>' +
          esc(effectiveSchool) +
          '</strong><span>' +
          esc(effectiveProduct) +
          '</span></div></div></div>' +
          row(c.brandThemeMode, c.brandThemeModes[brand.themeMode]) +
          row(
            c.brandAccent,
            brand.accentColor
              ? c.brandAccents[brand.accentPreset] + ' · ' + brand.accentColor
              : c.brandAccents[brand.accentPreset],
          ) +
          row(c.brandSmsLogin, brand.smsLoginEnabled ? c.yes : c.no) +
          '<p class="scope-note">' +
          esc(c.brandScopeHint) +
          '</p>',
      ) +
      card(
        c.brandSettings,
        field(
          c.brandSchoolName,
          inp(
            'brandSchoolName',
            brand.schoolName,
            'text',
            'maxlength="80" placeholder="' + esc(c.brandSchoolPlaceholder) + '"',
          ),
        ) +
          field(
            c.brandProductName,
            inp(
              'brandProductName',
              brand.productName,
              'text',
              'maxlength="80" placeholder="' + esc(c.brandProductPlaceholder) + '"',
            ),
          ) +
          field(
            c.brandLogoUrl,
            inp(
              'brandLogoUrl',
              brand.logoUrl,
              'text',
              'placeholder="' + esc(c.brandLogoPlaceholder) + '"',
            ),
          ) +
          '<div class="brand-file-row">' +
          field(c.brandLogoUpload, '<input id="brandLogoFile" type="file" accept="image/*">') +
          btn(c.brandUseCampusLogo, 'useCampusLogo', '', 'ghost small') +
          btn(c.brandClearLogo, 'clearBrandLogo', '', 'ghost small') +
          '</div>' +
          field(
            c.brandBgUrl,
            inp(
              'brandBgUrl',
              brand.backgroundUrl,
              'text',
              'placeholder="' + esc(c.brandBgPlaceholder) + '"',
            ),
          ) +
          '<div class="brand-file-row">' +
          field(c.brandBgUpload, '<input id="brandBgFile" type="file" accept="image/*">') +
          btn(c.brandUseCampusBg, 'useCampusBg', '', 'ghost small') +
          btn(c.brandClearBg, 'clearBrandBg', '', 'ghost small') +
          '</div>' +
          '<div class="form2">' +
          field(
            c.brandThemeMode,
            sel('brandThemeMode', Object.entries(c.brandThemeModes), brand.themeMode),
          ) +
          field(
            c.brandAccent,
            sel('brandAccent', Object.entries(c.brandAccents), brand.accentPreset),
          ) +
          '</div>' +
          '<div class="brand-file-row">' +
          field(
            c.brandAccentColor,
            inp(
              'brandAccentColor',
              brand.accentColor,
              'text',
              'maxlength="7" placeholder="' + esc(c.brandAccentColorPlaceholder) + '"',
            ),
          ) +
          btn(c.brandClearAccentColor, 'clearBrandAccentColor', '', 'ghost small') +
          '</div>' +
          '<label class="check-option"><input type="checkbox" id="brandSmsLogin" ' +
          (brand.smsLoginEnabled ? 'checked' : '') +
          '>' +
          esc(c.brandSmsLoginToggle) +
          '</label>' +
          actions(btn(c.brandSave, 'saveBrand'), btn(c.brandReset, 'resetBrand', '', 'ghost')),
      ) +
      '</div>'
    );
  }
  function studio() {
    if (!s) return heading(c.studio) + blank();
    if (s.status === 'ARCHIVED')
      return (
        heading(c.studio) +
        card(
          c.archived,
          row(c.readonly, c.archivedReadOnly, btn(c.reviews, 'nav', 'reviews', 'ghost')),
        )
      );
    const a = assignment,
      d = ui as Draft,
      policy = s.policy,
      price = safeQuote(d, a, policy);
    const group = d.outputMode === 'img' || d.outputMode === 'vid' ? d.outputMode : ui.modelGroup,
      buttons = MODEL_CATALOG.filter((m) => m.category === group)
        .map((m) => {
          const enabledByPolicy = isModelEnabledByPolicy(m.id, policy);
          const available =
            !policy.gatewayRoutes || !!gatewayRoute(policy, m.id, !!d.referenceAssetId);
          const allowed = available && isModelAllowedForAssignment(m, a, policy);
          const unitPoints = effectiveModelUnitPoints(m.id, policy);
          const suffix = !available
            ? ' · ' + c.boards.noGateway
            : enabledByPolicy
              ? ''
              : ' · ' + c.modelDisabledTag;
          return btn(
            m.name + ' · ' + formatPoints(unitPoints) + ' ' + c.pay + suffix,
            'model',
            m.id,
            'model-card ' + (ui[`${group}Model`] === m.id ? 'on' : ''),
            !allowed,
          );
        })
        .join('');
    const picker =
      '<section class="model-section"><div class="model-section-title"><strong>' +
      esc(c.models) +
      '</strong><div class="model-tabs">' +
      categories
        .map((cat, i) =>
          d.outputMode !== 'all'
            ? ''
            : btn([c.image, c.video, c.audio][i]!, 'modelGroup', cat, cat === group ? 'on' : ''),
        )
        .join('') +
      '</div></div><div class="model-grid">' +
      buttons +
      '</div></section>';
    const imgSpecs =
      d.outputMode !== 'vid' && a && ui.imgModel
        ? effectiveModelSpecs(ui.imgModel, a, policy, !!d.referenceAssetId)
        : undefined;
    const vidSpecs =
      d.outputMode !== 'img' && a && ui.vidModel
        ? effectiveModelSpecs(ui.vidModel, a, policy, !!d.referenceAssetId)
        : undefined;
    const specControls: string[] = [];
    if (imgSpecs?.policyConfiguredResolutions) {
      if (imgSpecs.resolutionConflict) {
        specControls.push('<p class="field-error-note">' + esc(c.specConflict) + '</p>');
      } else {
        specControls.push(
          field(
            c.image + ' · ' + c.resolution,
            sel(
              'imgResolution',
              [
                ['', c.specDefault],
                ...imgSpecs.allowedResolutions.map((r): [string, string] => [r, r]),
              ],
              ui.imgResolution,
            ),
          ),
        );
      }
    }
    if (vidSpecs?.policyConfiguredResolutions) {
      if (vidSpecs.resolutionConflict) {
        specControls.push('<p class="field-error-note">' + esc(c.specConflict) + '</p>');
      } else {
        specControls.push(
          field(
            c.video + ' · ' + c.resolution,
            sel(
              'vidResolution',
              [
                ['', c.specDefault],
                ...vidSpecs.allowedResolutions.map((r): [string, string] => [r, r]),
              ],
              ui.vidResolution,
            ),
          ),
        );
      }
    }
    if (vidSpecs?.policyConfiguredMaxSeconds && vidSpecs.maxSeconds !== null) {
      specControls.push(
        field(
          c.durationSeconds + ' (' + formatCopy(c.specMaxHint, { max: vidSpecs.maxSeconds }) + ')',
          policy.gatewayRoutes
            ? sel(
                'vidDuration',
                [
                  ['', c.specDefault],
                  ...(gatewayRoute(policy, ui.vidModel, !!d.referenceAssetId)?.durations ?? [])
                    .filter((n) => n <= vidSpecs.maxSeconds!)
                    .map((n): [string, string] => [String(n), String(n)]),
                ],
                ui.vidDuration,
              )
            : inp(
                'vidDuration',
                ui.vidDuration,
                'number',
                'min="1" max="' +
                  vidSpecs.maxSeconds +
                  '" step="1" placeholder="' +
                  esc(c.specDefault) +
                  '"',
              ),
        ),
      );
    }
    const specSection = specControls.length
      ? '<section class="spec-section"><strong>' +
        esc(c.specParams) +
        '</strong>' +
        specControls.join('') +
        '</section>'
      : '';
    const stageBadge = a?.stage?.trim() ? badge(c.stageTag + ' · ' + a.stage.trim(), 'live') : '';
    const limitBadges = a
      ? formatAssignmentLimitBadges(a)
          .map((b) => badge(b, 'neutral'))
          .join('')
      : '';
    const quoteError = price.error
      ? '<p class="quote-error" role="alert">' +
        esc(copyLabel(COPY.errors.api, price.error, COPY.errors.api.REQUEST_FAILED)) +
        '</p>'
      : '';
    const references = s.runs
      .filter(
        (r) => r.assignmentId === ui.asgn && ['SUCCEEDED', 'PARTIAL_SUCCEEDED'].includes(r.status),
      )
      .flatMap((r) => r.nodes.flatMap((n) => n.assets))
      .filter((asset) => /^image\/(png|jpeg|webp)$/.test(asset.contentType));
    const reference = references.find((x) => x.id === ui.referenceAssetId);
    const refControls =
      d.outputMode === 'all'
        ? ''
        : field(
            c.boards.ref,
            sel(
              'referenceAsset',
              [
                ['', c.boards.noRef],
                ...references.map((x, i): [string, string] => [
                  x.id,
                  c.boards.from + ' ' + (i + 1),
                ]),
              ],
              reference?.id ?? '',
            ),
          ) + (reference ? media(reference, c.boards.ref) : '');
    const boardActions =
      '<div class="actions board-actions">' +
      btn(c.boards.save, 'savePrivate', '', 'ghost small') +
      btn(c.boards.share, 'shareBoard', '', 'ghost small') +
      '</div>';
    const inspector =
      '<aside class="inspector"><section class="inspector-panel"><div class="inspector-body"><div class="cardhead"><h2>' +
      v.ic('tool') +
      esc(c.inspector) +
      '</h2></div>' +
      field(
        c.assignment,
        sel(
          'assignPick',
          s.assignments.filter((a) => a.isOpen).map((a) => [a.id, a.title]),
          ui.asgn,
        ),
      ) +
      (a
        ? '<div class="assignment-brief"><div class="asgn-meta">' +
          (a.manualSubmission ? badge(c.manualSubmissionBadge, 'live') : '') +
          (a.groupWork ? badge(c.groupWorkBadge, 'live') : '') +
          stageBadge +
          badge(c.dueAt + ' · ' + formatDueAt(a.dueAt), isPastDue(a.dueAt) ? 'warn' : 'neutral') +
          (isPastDue(a.dueAt) ? badge(c.overdueNotice, 'warn') : '') +
          limitBadges +
          (s.view.dailyRunLimit
            ? badge(c.spaceDaily + ' · ' + s.view.dailyRunLimit, 'neutral')
            : '') +
          '</div>' +
          '<p class="field-hint">' +
          esc(a.manualSubmission ? c.manualSubmissionStudentHint : c.autoSubmissionStudentHint) +
          '</p>' +
          (a.requirements?.trim()
            ? a.requirements.trim().length > 140
              ? '<details class="asgn-brief-details"><summary>' +
                esc(c.requirements) +
                '</summary><p class="asgn-req">' +
                esc(a.requirements.trim()) +
                '</p></details>'
              : '<p class="asgn-req">' + esc(a.requirements.trim()) + '</p>'
            : '') +
          '</div>' +
          field(c.prompt, area('prompt', ui.draft, 3)) +
          (student
            ? boardActions +
              field(
                c.boards.mode,
                sel(
                  'outputMode',
                  [
                    ...(policy.gatewayRoutes ? [] : [['all', c.boards.all] as [string, string]]),
                    ['img', c.boards.img],
                    ['vid', c.boards.vid],
                  ],
                  d.outputMode,
                ),
              ) +
              refControls
            : '') +
          picker +
          specSection
        : empty(c.noAssignment)) +
      '</div>' +
      (a
        ? '<div class="quote"><div class="quote-line"><div><small>' +
          '<span class="billing-space">' +
          esc(s.name) +
          '</span>' +
          esc(c.quote + ' · ' + c.mode[a.billingUnit]) +
          '</small><strong>' +
          formatPoints(price.points) +
          ' <small>' +
          esc(c.pay) +
          '</small></strong></div></div>' +
          quoteError +
          (student
            ? btn(
                a.manualSubmission ? c.submitGenerateManual : c.submitGenerateAuto,
                'generate',
                '',
                'btn submit-btn',
                !a.isOpen || !price.points || Boolean(price.error),
              )
            : badge(c.viewStudio)) +
          '</div>'
        : '') +
      '</section></aside>';
    const tools = v.workspaceTools(s.id, a),
      img = price.steps.find((x) => x.modelId === d.imgModel),
      im = img ? effectiveModelUnitPoints(img.modelId, policy) : 0;
    const previewNode = s.runs
      .filter((r) => r.assignmentId === ui.asgn)
      .flatMap((r) => r.nodes)
      .find((n) => n.stepIndex === ui.previewStep && n.assets.length);
    let monitor = v.monitorView(s.id);
    const preview = previewNode?.assets[0];
    if (preview && mediaKind(preview) !== 'image')
      monitor = monitor.replace(/<div class="blank-message">[\s\S]*?<\/div>/, () =>
        media(preview, c.preview),
      );
    const gatewayBanner =
      data.health?.aiGatewayProvider === 'mock'
        ? '<div class="gateway-mode-banner mock" role="status">' +
          esc(c.gatewayModeMockBanner) +
          '</div>'
        : '';
    return (
      heading(
        c.studio,
        (policy.version !== 0 && policy.version !== 'baseline'
          ? badge(formatCopy(c.policyVersionTag, { version: policy.version }), 'neutral')
          : '') + btn(c.detail, 'space', s.id, 'ghost small'),
      ) +
      gatewayBanner +
      (student && a ? '<div id="draft-notice" role="status" hidden></div>' : '') +
      v.studioToolbar(s.id) +
      '<div class="studio-grid"><div class="studio-work">' +
      (tools ? '<div class="mode-tools">' + tools + '</div>' : '') +
      monitor +
      v.pipeline(s.id, [im, im * 2, Math.max(0, price.points - im * 3)]) +
      '</div>' +
      inspector +
      '</div><div class="grid equal studio-bottom">' +
      card(
        c.workHistory,
        s.runs
          .slice(0, 4)
          .map((r) =>
            row(
              r.id,
              c.runStatus[r.status],
              actions(
                runSubmitted(s, r.id) ? badge(c.submittedWorkBadge, 'good') : '',
                canSubmitManual(s, r)
                  ? btn(c.submitWork, 'submitWork', s.id + '|' + r.id, 'btn small')
                  : '',
                btn(c.details, 'task', r.id, 'ghost small'),
              ),
            ),
          )
          .join('') || empty(c.emptyTasks),
      ) +
      card(
        student ? c.myWallet : c.fullBudget,
        metrics([
          [c.available, student ? (s.view.myAvailablePoints ?? '0') : pool(s.id)],
          [c.frozen, student ? (s.view.myTaskFrozenPoints ?? '0') : (s.view.frozenPoints ?? '0')],
        ]),
      ) +
      '</div>'
    );
  }
  function page() {
    switch (ui.page) {
      case 'home':
        if (ta)
          return (
            heading(c.taHome) +
            card(
              c.spaces,
              data.items
                .map((x) => row(x.name, c.readonly, btn(c.enter, 'space', x.id, 'ghost small')))
                .join('') || blank(),
            )
          );
        return v.dashboard();
      case 'spaces':
        return ta
          ? heading(c.spaces) +
              data.items.map((x) => card(x.name, btn(c.enter, 'space', x.id))).join('')
          : v.spaceList();
      case 'detail':
        return detail();
      case 'wallet':
        return budget();
      case 'members':
        return members();
      case 'accounts':
        return accountsPage();
      case 'brand':
        return brandPage();
      case 'ledger':
        return v.ledgerPage();
      case 'reviews': {
        const list = works.filter((w) => ui.filter === 'all' || w.statusCode === ui.filter),
          w = list[0],
          r = w && records.find((r) => r.id === w.task);
        const wall = v.workTable(list.slice().reverse());
        const details =
          list.length === 1 && r
            ? card(
                c.artifacts,
                '<div class="review-files">' +
                  assets(r)
                    .map(({ asset, model }) =>
                      row(
                        model,
                        formatPoints(asset.byteLength) + ' B',
                        btn(c.preview, 'asset', asset.id, 'ghost small'),
                      ),
                    )
                    .join('') +
                  '</div>' +
                  row(c.prompt, r.prompt) +
                  row(c.task, r.id),
                badge(c.ready, 'good'),
                'review-details',
              )
            : '';
        return (
          heading(student ? c.stageReview : c.titleReview, badge(String(list.length), 'neutral')) +
          filters(
            field(
              c.status,
              sel(
                'filter',
                [
                  ['all', c.all],
                  ['PENDING', c.pending],
                  ['REVIEWED', c.reviewed],
                ],
                ui.filter,
              ),
            ),
          ) +
          (details ? '<div class="review-focus">' + wall + details + '</div>' : wall)
        );
      }
      case 'studio':
        return studio();
      case 'task': {
        const r = records.find((r) => r.id === ui.task);
        return r ? taskView(r) : empty(c.emptyTasks);
      }
      case 'tasks':
        return (
          heading(c.tasks) +
          '<div class="task-feed">' +
          (records
            .map((r) => {
              const sp = data.items.find((item) => item.id === r.space);
              const asgn = sp?.assignments.find((item) => item.id === r.assignmentId);
              const subText = [
                spaceTitle(r.space),
                asgn?.title,
                new Date(r.enqueuedAt).toLocaleString('zh-CN', { timeZone: CAMPUS_TIME_ZONE }),
              ]
                .filter(Boolean)
                .join(' · ');
              const isSubmitted = runSubmitted(sp, r.id);
              const canManual = canSubmitManual(sp, r);
              return (
                '<article class="task-item"><div class="task-info">' +
                v.textCell(r.id, subText) +
                (r.prompt
                  ? '<p class="task-prompt-excerpt">' + esc(r.prompt.slice(0, 120)) + '</p>'
                  : '') +
                '<div class="asgn-meta">' +
                badge(c.runStatus[r.status]) +
                (isSubmitted ? badge(c.submittedWorkBadge, 'good') : '') +
                '</div>' +
                '</div><div class="task-side">' +
                metrics([
                  [c.frozen, r.frozenPoints],
                  [c.settled, r.settledPoints],
                ]) +
                actions(
                  canManual
                    ? btn(c.submitWork, 'submitWork', r.space + '|' + r.id, 'btn small')
                    : '',
                  btn(c.details, 'task', r.id, 'ghost small'),
                ) +
                '</div></article>'
              );
            })
            .join('') || empty(c.emptyTasks)) +
          '</div>'
        );
      case 'gallery':
        return gallery();
      case 'claims':
        return heading(c.claimsNav) + '<div id="identity-claims-host"></div>';
      case 'invites':
        return heading(c.invitesNav) + '<div id="student-invites-host"></div>';
      case 'account':
        return heading(c.studentAccountNav) + '<div id="student-account-host"></div>';
      case 'handover':
        return (
          heading(c.handover) +
          (!s
            ? blank()
            : card(
                c.owner,
                spaceSelect() +
                  row(c.owner, s.ownerName ?? c.absent) +
                  field(
                    c.handoverTo,
                    sel(
                      'toTeacher',
                      data.teachers.map((t) => [t.id, t.displayName + ' · ' + t.account]),
                      '',
                    ),
                  ) +
                  btn(c.handoverSave, 'swap', s.id, 'btn', s.status === 'ARCHIVED'),
              ))
        );
    }
  }
  return {
    v,
    page,
    s,
    assignment,
    records,
    works,
    area,
    spaceSelect,
    classProgressRows,
    accountsTable,
  };
}
