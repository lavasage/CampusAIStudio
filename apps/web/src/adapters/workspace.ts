import {
  COPY,
  formatCopy,
  MODEL_CATALOG,
  CreateSpaceSchema,
  IdResultSchema,
  ExitResultSchema,
  RosterResultSchema,
  PublishAssignmentSchema,
  InterventionSchema,
  MemberChangeSchema,
  AllocationSchema,
  ReserveAllocationSchema,
  SupplementSchema,
  ReviewSchema,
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
import { canvasControls } from './canvas.js';
import {
  initialUI,
  ledgerFilters,
  media,
  menuLabels,
  menus,
  presentation,
  spacePath,
  type Page,
} from './prototype-views.js';

type Callbacks = { logout: () => void; expired: () => void; theme: () => void };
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
  const state = initialUI(),
    keys = new IntentKeys(),
    drafts = new Map<string, Draft>(),
    canvas = canvasControls(root, signal);
  let data: CampusData,
    view: ReturnType<typeof presentation>,
    busy = false,
    pendingPage: Page | undefined,
    refreshVersion = 0,
    term = '';
  const polls = new Map<string, ReturnType<typeof setTimeout>>();
  const pausedPolls = new Set<string>();
  let formAction: (() => Promise<void>) | undefined;
  const contextKey = () => JSON.stringify([state.k, state.asgn]);
  const val = (id: string) => $<HTMLInputElement>(id)?.value ?? '';
  const checked = (id: string) => $<HTMLInputElement>(id)?.checked ?? false;
  const button = (label: string, a: string) =>
    '<button class="btn" type="button" data-a="' + a + '">' + esc(label) + '</button>';
  const message = (s: string, err = false) => {
    if (signal.aborted) return;
    const node = dialog.open ? ($('form-status') ?? $('toast')) : $('toast');
    node.textContent = s;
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
    message(errorText(error), true);
  }
  $('identity').textContent = [...new Set([user.displayName, user.account, COPY.roles[role]])].join(
    ' · ',
  );
  $('tenant').textContent = '';
  $('tenant').hidden = true;
  root.querySelector('.brand-text strong')!.textContent = user.tenantName;
  root.querySelector('.brand-text span')!.textContent = COPY.brand.product;
  root.querySelector('[data-a="logout"]')!.textContent = COPY.login.session.logout;
  const refreshButton = document.createElement('button');
  refreshButton.className = 'helpbtn';
  refreshButton.dataset.a = 'refresh';
  refreshButton.textContent = c.refresh;
  $('identity').before(refreshButton);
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
    Object.assign(state, drafts.get(contextKey()) ?? createDraft(a));
  }
  function render(fit = false) {
    if (signal.aborted || !data) return;
    view = presentation(user, state, data);
    const icons = {
      home: 'home',
      spaces: 'space',
      members: 'people',
      wallet: 'wallet',
      handover: 'people',
      ledger: 'ledger',
      reviews: 'gallery',
      studio: 'studio',
      tasks: 'task',
      gallery: 'gallery',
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
    main.dataset.page = state.page;
    main.innerHTML = view.page();
    for (const entry of main.querySelectorAll<HTMLButtonElement>('[data-a="openStudio"]')) {
      entry.disabled =
        data.items.find((space) => space.id === entry.dataset.v)?.status === 'ARCHIVED';
    }
    // Membership exit is a student self-service operation; the prototype's
    // per-member teacher shortcut has no corresponding authority.
    main.querySelectorAll('[data-a="exit"]').forEach((el) => el.remove());
    if (user.role === 'STUDENT' && state.page === 'detail' && view.s?.status === 'ACTIVE')
      main.insertAdjacentHTML('beforeend', view.v.btn(c.exit, 'leave', '', 'ghost small'));
    if (state.page === 'studio') {
      if (fit) canvas.fit();
      else canvas.draw();
    }
  }
  async function refresh() {
    const version = ++refreshVersion;
    const next = await loadCampus(user, signal, term);
    if (signal.aborted || version !== refreshVersion) return;
    data = next;
    term = data.semesterId;
    draftFor(
      data.items.some((s) => s.id === state.k) ? state.k : (data.items[0]?.id ?? ''),
      state.asgn,
    );
    render(true);
    if (role === 'STUDENT')
      for (const space of data.items)
        for (const run of space.runs)
          if (!terminal(run.status) && !pausedPolls.has(run.id)) poll(run.id);
  }
  function go(page: Page, k?: string, a?: string) {
    dialog.close();
    if (k) draftFor(k, a);
    state.page = page;
    state.query = '';
    state.filter = 'all';
    state.filterEvent = state.filterActor = state.filterSpace = 'all';
    state.ledgerSort = 'time_desc';
    render(true);
    main.scrollTop = 0;
    main.focus({ preventScroll: true });
  }
  function modal(title: string, html: string, save?: () => Promise<void>) {
    formAction = save;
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
  async function saved(path: string, body?: unknown) {
    await write(path, body);
    dialog.close();
    message(c.saved);
    try {
      await refresh();
    } catch (error) {
      if (signal.aborted) return;
      main.innerHTML = button(c.retryLoad, 'refresh');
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
      input('title', c.title) +
        v.field(c.billing, v.sel('billing', options(c.mode), 'PER_STEP')) +
        '<label class="check-option"><input type="checkbox" id="classroom" checked>' +
        esc(c.classroom) +
        '</label><fieldset><legend>' +
        esc(c.models) +
        '</legend>' +
        models +
        '</fieldset>',
      async () => {
        const allowedModelIds = Array.from(
          root.querySelectorAll<HTMLInputElement>('input[name=models]:checked'),
        ).map((el) => el.value);
        await saved(
          spacePath(s) + '/assignments',
          PublishAssignmentSchema.parse({
            title: val('title'),
            billingUnit: val('billing'),
            isClassroomMode: checked('classroom'),
            allowedModelIds,
          }),
        );
      },
    );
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
    modal(
      c.import,
      view.v.field(c.rosterFile, '<input id="rosterFile" type="file" accept=".csv,text/csv">') +
        textField('csv', c.csvHint),
      async () => {
        const path = spacePath(s) + '/roster/import',
          body = { csv: val('csv') };
        const { imported } = await api(path, RosterResultSchema, {
          body,
          key: keys.key(path, body),
          signal,
        });
        keys.confirmed(path, body);
        dialog.close();
        message(formatCopy(c.imported, { count: imported }));
        await refresh();
      },
    );
  }
  function openReview(id: string) {
    const s = data.items.find((s) => s.submissions.some((w) => w.id === id)),
      sub = s?.submissions.find((w) => w.id === id);
    if (!s || !sub) return;
    const review = sub.review,
      can = s.canManage && role === 'TEACHER';
    const delivered =
      s.runs.find((r) => r.id === sub.workflowRunId)?.nodes.flatMap((n) => n.assets) ?? [];
    const body = delivered.map((a) => view.v.btn(c.preview, 'asset', a.id, 'ghost small')).join('');
    modal(
      c.reviewNote,
      body +
        (can
          ? input(
              'score',
              c.score,
              'number',
              String(review?.score ?? ''),
              'min="0" max="100" step="1"',
            ) +
            textField('comment', c.comment, review?.comment) +
            '<label class="check-option"><input id="recommend" type="checkbox" ' +
            (review?.recommended ? 'checked' : '') +
            '>' +
            esc(c.recommend) +
            '</label>'
          : review
            ? view.v.row(c.score, String(review.score)) +
              view.v.row(c.comment, review.comment) +
              (review.recommended ? view.v.badge(c.recommend) : '')
            : view.v.empty(c.pending)),
      can
        ? async () =>
            saved(
              spacePath(s) + '/submissions/' + segment(id) + '/review',
              ReviewSchema.parse({
                score: numberValue('score'),
                comment: val('comment'),
                recommended: checked('recommend'),
              }),
            )
        : undefined,
    );
  }
  function openAsset(id: string) {
    const r = view.records.find((r) => r.nodes.some((n) => n.assets.some((a) => a.id === id))),
      a = r?.nodes.flatMap((n) => n.assets).find((a) => a.id === id);
    if (!a || !r) return;
    modal(
      c.preview,
      media(a, c.delivery) +
        view.v.row(c.byteSize, a.byteLength + ' B') +
        '<div class="actions"><a class="btn" href="' +
        esc(assetUrl(id)) +
        '" download>' +
        esc(c.download) +
        '</a>' +
        (role === 'STUDENT' &&
        assignmentOpen(
          data.items.find((space) => space.id === r.space),
          r.assignmentId,
        )
          ? view.v.btn(c.useAgain, 'useAgain', r.id, 'ghost')
          : '') +
        '</div>',
    );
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
    const body = rerun ? { spaceId: s.id } : generationIntent(s.id, a!, state);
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
    if (a === 'logout') {
      callbacks.logout();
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
      await refresh();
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
      case 'nav':
        if ((menus[role] as readonly string[]).includes(value)) {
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
      case 'detailFunds':
        go('wallet', value);
        return;
      case 'publish':
        if (s) openPublish(s);
        return;
      case 'editCap':
        if (s) openAdjustment(s, value);
        return;
      case 'import':
        if (s) openImport(s);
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
          state.modelGroup = m[2] === 'vid' ? 'vid' : m[2] === 'aud' ? 'aud' : 'img';
          if (m[0] === 'director') state.previewStep = 2;
        }
        break;
      }
      case 'modelGroup':
        if (value === 'img' || value === 'vid' || value === 'aud') state.modelGroup = value;
        break;
      case 'model':
        state[(state.modelGroup + 'Model') as 'imgModel' | 'vidModel' | 'audModel'] = value;
        break;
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
    render();
  }
  async function dispatch(fn: () => Promise<void>) {
    if (busy) return;
    busy = true;
    root.setAttribute('aria-busy', 'true');
    try {
      await fn();
    } catch (e) {
      failure(e);
    } finally {
      busy = false;
      root.removeAttribute('aria-busy');
      if (pendingPage && !signal.aborted) {
        const page = pendingPage;
        pendingPage = undefined;
        void dispatch(() => action('nav', page));
      }
    }
  }
  root.addEventListener(
    'click',
    (e) => {
      const el = (e.target as Element).closest<HTMLElement>('[data-a]');
      if (!el || el.matches(':disabled')) return;
      e.preventDefault();
      if (
        busy &&
        el.dataset.a === 'nav' &&
        (menus[role] as readonly string[]).includes(el.dataset.v ?? '')
      ) {
        pendingPage = el.dataset.v as Page;
        return;
      }
      void dispatch(() => action(el.dataset.a!, el.dataset.v ?? ''));
    },
    { signal },
  );
  root.addEventListener(
    'submit',
    (e) => {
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
      if (el.id === 'searchText' && state.page === 'ledger') {
        state.query = el.value;
        const next = presentation(user, state, data);
        const wrapper = document.createElement('div');
        wrapper.innerHTML = next.v.ledgerPage();
        for (const id of ['ledgerResults', 'ledgerCount'])
          $(id).replaceChildren(...wrapper.querySelector('#' + id)!.childNodes);
      }
    },
    { signal },
  );
  root.addEventListener(
    'change',
    (e) => {
      const el = e.target as HTMLInputElement;
      void dispatch(async () => {
        switch (el.id) {
          case 'termPick':
            term = el.value;
            await refresh();
            return;
          case 'spacePick':
            draftFor(el.value);
            break;
          case 'assignPick':
            draftFor(state.k, el.value);
            break;
          case 'filter':
          case 'monitor':
          case 'filterSpace':
          case 'filterActor':
          case 'filterEvent':
          case 'ledgerSort':
          case 'soundtrack':
            state[el.id] = el.value;
            break;
          case 'rosterFile': {
            const file = el.files?.[0];
            if (file) {
              if (file.size > 128000) throw new RequestError(400, 'INVALID_ROSTER');
              $<HTMLTextAreaElement>('csv').value = await file.text();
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
    main.innerHTML = button(c.retryLoad, 'refresh');
    failure(e);
  });
  return abort;
}
