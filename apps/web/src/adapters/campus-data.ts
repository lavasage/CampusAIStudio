import {
  COPY,
  MODEL_CATALOG,
  SpaceListSchema,
  SpaceViewSchema,
  SubmissionViewSchema,
  SemesterListSchema,
  SemesterViewSchema,
  LedgerRowsSchema,
  CampusRunSchema,
  TeachingRosterSchema,
  TeacherOptionsSchema,
  type SessionUser,
} from '@campus-ai/shared';
import { boardContent } from './studio-board.js';
import { api, RequestError, segment } from './http.js';
import {
  AccountListSchema,
  DEFAULT_SPACE_POLICY,
  ExtendedAssignmentViewSchema,
  ExtendedSubmitRunSchema,
  ExtendedSupplementViewSchema,
  HealthStatusSchema,
  SpaceAssistantListSchema,
  SpaceGroupListSchema,
  SpacePolicySchema,
  SemesterPolicyResponseSchema,
  type AccountItem,
  type ExtendedWorkflowStep,
  type HealthStatus,
  type SpaceAssistantItem,
  type SpaceGroupItem,
  type SpacePolicy,
} from './contracts.js';
import {
  buildStepSpecs,
  computeStepQuote,
  isModelAllowedForAssignment,
  gatewayRoute,
} from './policy.js';

function isOptionalEndpointError(error: unknown) {
  return (
    error instanceof RequestError &&
    (error.status === 404 || error.status === 405 || error.status === 501)
  );
}

async function loadAccounts(
  signal: AbortSignal,
): Promise<{ accounts: AccountItem[]; accountsUnavailable: boolean }> {
  try {
    const accounts = await api('/accounts', AccountListSchema, { signal });
    return { accounts, accountsUnavailable: false };
  } catch (error) {
    if (isOptionalEndpointError(error)) {
      return { accounts: [], accountsUnavailable: true };
    }
    throw error;
  }
}

async function loadHealth(signal: AbortSignal): Promise<HealthStatus | undefined> {
  try {
    const response = await fetch('/health', {
      method: 'GET',
      credentials: 'include',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    });
    if (!response.ok) return undefined;
    const parsed = HealthStatusSchema.safeParse(await response.json().catch(() => null));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

async function loadSpacePolicy(spacePath: string, signal: AbortSignal): Promise<SpacePolicy> {
  try {
    return await api(spacePath + '/policy', SpacePolicySchema, { signal });
  } catch (error) {
    if (isOptionalEndpointError(error) || (error instanceof RequestError && error.status === 403)) {
      return { ...DEFAULT_SPACE_POLICY };
    }
    throw error;
  }
}

async function loadSpaceGroups(
  spacePath: string,
  signal: AbortSignal,
): Promise<{ groups: SpaceGroupItem[]; groupsUnavailable: boolean }> {
  try {
    const groups = await api(spacePath + '/groups', SpaceGroupListSchema, { signal });
    return { groups, groupsUnavailable: false };
  } catch (error) {
    if (isOptionalEndpointError(error) || (error instanceof RequestError && error.status === 403)) {
      return { groups: [], groupsUnavailable: true };
    }
    throw error;
  }
}

async function loadSpaceAssistants(
  spacePath: string,
  signal: AbortSignal,
): Promise<{ assistants: SpaceAssistantItem[]; assistantsUnavailable: boolean }> {
  try {
    const assistants = await api(spacePath + '/assistants', SpaceAssistantListSchema, { signal });
    return { assistants, assistantsUnavailable: false };
  } catch (error) {
    if (isOptionalEndpointError(error) || (error instanceof RequestError && error.status === 403)) {
      return { assistants: [], assistantsUnavailable: true };
    }
    throw error;
  }
}

async function loadSemesterPolicy(
  semesterId: string,
  signal: AbortSignal,
): Promise<{ semesterPolicy: SpacePolicy | undefined; semesterPolicyUnavailable: boolean }> {
  try {
    const { policy: semesterPolicy } = await api(
      '/semesters/' + segment(semesterId) + '/policy',
      SemesterPolicyResponseSchema,
      { signal },
    );
    return { semesterPolicy, semesterPolicyUnavailable: false };
  } catch (error) {
    if (isOptionalEndpointError(error) || (error instanceof RequestError && error.status === 403)) {
      return { semesterPolicy: undefined, semesterPolicyUnavailable: true };
    }
    throw error;
  }
}

export async function loadCampus(user: SessionUser, signal: AbortSignal, termId = '') {
  const admin = user.role === 'SCHOOL_ADMIN',
    teacher = user.role === 'TEACHER',
    ta = user.role === 'TA';
  const get = <T>(path: string, schema: { parse: (v: unknown) => T }) =>
    api(path, schema, { signal });
  async function deliveries(path: string) {
    if (!teacher && user.role !== 'STUDENT') return { runs: [], submissions: [] };
    // Reads can straddle a submission. Never classify a student from incompatible
    // lists. Retry the pair once, and surface a failed refresh if they still differ.
    for (let attempt = 0; attempt < 2; attempt++) {
      const [runs, submissions] = await Promise.all([
        get(path + '/runs', CampusRunSchema.array()),
        get(path + '/submissions', SubmissionViewSchema.array()),
      ]);
      const submitted = new Set(submissions.map((w) => w.workflowRunId).filter(Boolean));
      const consistent = runs.every((r) => {
        const found = submitted.delete(r.id);
        return r.hasSubmission === undefined || r.hasSubmission === found;
      });
      if (consistent && !submitted.size) return { runs, submissions };
    }
    throw new RequestError(503, 'REQUEST_FAILED');
  }
  const [spaces, terms, ledger, teachers, accountState, health] = await Promise.all([
    get('/spaces', SpaceListSchema),
    admin || teacher ? get('/semesters', SemesterListSchema) : [],
    ta ? [] : get('/ledger', LedgerRowsSchema),
    admin ? get('/teachers', TeacherOptionsSchema) : [],
    admin
      ? loadAccounts(signal)
      : Promise.resolve({ accounts: [] as AccountItem[], accountsUnavailable: false }),
    loadHealth(signal),
  ]);
  const semesterId = terms.find((t) => t.id === termId)?.id ?? terms[0]?.id ?? '';
  const [budget, policyState, items] = await Promise.all([
    admin && semesterId ? get('/semesters/' + segment(semesterId), SemesterViewSchema) : undefined,
    admin && semesterId
      ? loadSemesterPolicy(semesterId, signal)
      : Promise.resolve({
          semesterPolicy: undefined as SpacePolicy | undefined,
          semesterPolicyUnavailable: true,
        }),
    Promise.all(
      spaces
        .filter((s) => !admin || s.semesterId === semesterId)
        .map(async (s) => {
          const path = '/spaces/' + segment(s.id);
          const [
            view,
            assignments,
            { runs, submissions },
            supplements,
            roster,
            policy,
            groupState,
            assistantState,
          ] = await Promise.all([
            get(path, SpaceViewSchema),
            get(path + '/assignments', ExtendedAssignmentViewSchema.array()),
            deliveries(path),
            user.role !== 'STUDENT'
              ? get(path + '/supplements', ExtendedSupplementViewSchema.array())
              : [],
            ta ? get(path + '/roster', TeachingRosterSchema) : [],
            loadSpacePolicy(path, signal),
            teacher || user.role === 'STUDENT'
              ? loadSpaceGroups(path, signal)
              : Promise.resolve({ groups: [] as SpaceGroupItem[], groupsUnavailable: true }),
            teacher && s.canManage
              ? loadSpaceAssistants(path, signal)
              : Promise.resolve({
                  assistants: [] as SpaceAssistantItem[],
                  assistantsUnavailable: true,
                }),
          ]);
          return {
            ...s,
            view,
            assignments,
            runs,
            submissions,
            supplements,
            roster,
            policy,
            groups: groupState.groups,
            groupsUnavailable: groupState.groupsUnavailable,
            assistants: assistantState.assistants,
            assistantsUnavailable: assistantState.assistantsUnavailable,
          };
        }),
    ),
  ]);
  return {
    items,
    terms,
    budget,
    semesterId,
    ledger,
    teachers,
    accounts: accountState.accounts,
    accountsUnavailable: accountState.accountsUnavailable,
    semesterPolicy: policyState.semesterPolicy,
    semesterPolicyUnavailable: policyState.semesterPolicyUnavailable,
    health,
  };
}
export type CampusData = Awaited<ReturnType<typeof loadCampus>>;
export type Space = CampusData['items'][number];
export type Assignment = Space['assignments'][number];
export function assignmentOpen(space: Space | undefined, id: string) {
  return space?.status === 'ACTIVE' && space.assignments.some((a) => a.id === id && a.isOpen);
}
export const c = COPY.campus;
export const categories = ['img', 'vid', 'aud'] as const;
export type Category = (typeof categories)[number];
export const modules = [
  ['canvas', c.tabs.canvas, 'img', 'layers'],
  ['script', c.tabs.script, 'script', 'pen'],
  ['asset', c.tabs.asset, 'asset', 'gallery'],
  ['director', c.tabs.director, 'vid', 'camera'],
  ['audio', c.tabs.audio, 'aud', 'sound'],
] as const;

export function createDraft(assignment?: Assignment, policy: SpacePolicy = DEFAULT_SPACE_POLICY) {
  const allowed = MODEL_CATALOG.filter((m) => isModelAllowedForAssignment(m, assignment, policy));
  const model = (cat: Category) =>
    (
      allowed.find((m) => m.category === cat && gatewayRoute(policy, m.id, false)) ??
      allowed.find((m) => m.category === cat)
    )?.id ?? '';
  const single = policy.gatewayRoutes !== undefined;
  const primary =
    allowed.find((m) => gatewayRoute(policy, m.id, false))?.category ??
    (model('img') ? 'img' : 'vid');
  return {
    draft: '',
    shots: ['', '', '', ''],
    styleRef: '',
    lockStyle: true,
    camera: c.cameraOptions.orbit,
    ratio: '16:9',
    narration: '',
    soundtrack: c.ambience,
    studioMod: 'canvas',
    node: 'img',
    modelGroup: (single ? primary : 'img') as Category,
    previewStep: 0,
    source: '',
    outputMode: single ? primary : 'all',
    referenceAssetId: '',
    imgModel: model('img'),
    vidModel: model('vid'),
    audModel: model('aud'),
    imgResolution: '',
    vidResolution: '',
    vidDuration: '',
  };
}
export type Draft = ReturnType<typeof createDraft>;

function draftSteps(
  draft: Draft,
  assignment: Assignment,
  policy: SpacePolicy = DEFAULT_SPACE_POLICY,
): ExtendedWorkflowStep[] {
  const steps: ExtendedWorkflowStep[] = [];
  if (draft.outputMode === 'img' || draft.outputMode === 'vid') {
    const isImage = draft.outputMode === 'img';
    const modelId = isImage ? draft.imgModel : draft.vidModel;
    if (!modelId) throw Error('MODEL_NOT_ALLOWED');
    const selected = isImage
      ? { resolution: draft.imgResolution }
      : { resolution: draft.vidResolution, durationSeconds: draft.vidDuration };
    return [
      {
        modelId,
        quantity: 1,
        ...buildStepSpecs(modelId, selected, assignment, policy, !!draft.referenceAssetId),
        ...(draft.referenceAssetId ? { referenceAssetId: draft.referenceAssetId } : {}),
      },
    ];
  }
  const compactImage =
    typeof assignment.limits?.perRun === 'number' && assignment.limits.perRun < 3;
  if (draft.imgModel && draft.imgModel !== 'none') {
    const imgSpecs = buildStepSpecs(
      draft.imgModel,
      { resolution: draft.imgResolution },
      assignment,
      policy,
    );
    steps.push({ modelId: draft.imgModel, quantity: 1, ...imgSpecs });
    if (!compactImage) {
      steps.push({ modelId: draft.imgModel, quantity: 2, ...imgSpecs });
    }
  }
  if (draft.vidModel && draft.vidModel !== 'none') {
    const vidSpecs = buildStepSpecs(
      draft.vidModel,
      { resolution: draft.vidResolution, durationSeconds: draft.vidDuration },
      assignment,
      policy,
    );
    steps.push({ modelId: draft.vidModel, quantity: 1, ...vidSpecs });
  }
  if (draft.audModel && draft.audModel !== 'none') {
    const audSpecs = buildStepSpecs(draft.audModel, {}, assignment, policy);
    steps.push({ modelId: draft.audModel, quantity: 1, ...audSpecs });
  }
  return steps;
}

export function quote(
  draft: Draft,
  assignment: Assignment,
  policy: SpacePolicy = DEFAULT_SPACE_POLICY,
) {
  const steps = draftSteps(draft, assignment, policy);
  return computeStepQuote(steps, assignment, policy);
}

export function safeQuote(
  draft: Draft,
  assignment: Assignment | undefined,
  policy: SpacePolicy = DEFAULT_SPACE_POLICY,
): { steps: ExtendedWorkflowStep[]; points: number; error?: string } {
  if (!assignment) return { steps: [], points: 0 };
  try {
    return quote(draft, assignment, policy);
  } catch (err) {
    return {
      steps: [],
      points: 0,
      error: err instanceof Error ? err.message : 'MODEL_NOT_ALLOWED',
    };
  }
}

export function generationIntent(
  spaceId: string,
  assignment: Assignment,
  d: Draft,
  policy: SpacePolicy = DEFAULT_SPACE_POLICY,
) {
  if (!d.draft.trim()) throw Error('EMPTY_PROMPT');
  const notes = [
    [c.shots, d.shots.filter(Boolean).join(' / ')],
    [c.style, d.styleRef],
    [c.styleLock, d.lockStyle ? c.yes : c.no],
    [c.camera, d.camera],
    [c.format, d.ratio],
    [c.narration, d.narration],
    [c.soundtrack, d.soundtrack],
    [c.studioReference, d.source],
  ];
  return ExtendedSubmitRunSchema.parse({
    board: boardContent(d),
    spaceId,
    assignmentId: assignment.id,
    prompt: [d.draft.trim(), ...notes.filter(([, v]) => v).map(([k, v]) => k + ' · ' + v)].join(
      '\n',
    ),
    steps: quote(d, assignment, policy).steps,
  });
}
export const assetUrl = (id: string, preview = false) =>
  '/api/v1/assets/' + segment(id) + '/content' + (preview ? '?preview=1' : '');
export const terminal = (s: string) =>
  ['SUCCEEDED', 'PARTIAL_SUCCEEDED', 'FAILED', 'CANCELLED'].includes(s);
export const escapeHtml = (v: unknown) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!,
  );
export const formatPoints = (v: string | number | bigint = 0) => BigInt(v).toLocaleString('zh-CN');

export class IntentKeys {
  private pending = new Map<string, string>();
  key(path: string, body: unknown) {
    const intent = JSON.stringify([path, body]);
    let key = this.pending.get(intent);
    if (!key) {
      key = crypto.randomUUID();
      this.pending.set(intent, key);
    }
    return key;
  }
  confirmed(path: string, body: unknown) {
    this.pending.delete(JSON.stringify([path, body]));
  }
}
