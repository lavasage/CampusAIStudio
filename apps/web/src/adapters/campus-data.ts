import {
  COPY,
  MODEL_CATALOG,
  SpaceListSchema,
  SpaceViewSchema,
  SubmissionViewSchema,
  SemesterListSchema,
  SemesterViewSchema,
  SupplementViewSchema,
  LedgerRowsSchema,
  CampusRunSchema,
  TeachingRosterSchema,
  TeacherOptionsSchema,
  SubmitRunSchema,
  sumPoints,
  type SessionUser,
} from '@campus-ai/shared';
import { api, RequestError, segment } from './http.js';
import { AccountListSchema, ExtendedAssignmentViewSchema, type AccountItem } from './contracts.js';

async function loadAccounts(
  signal: AbortSignal,
): Promise<{ accounts: AccountItem[]; accountsUnavailable: boolean }> {
  try {
    const accounts = await api('/accounts', AccountListSchema, { signal });
    return { accounts, accountsUnavailable: false };
  } catch (error) {
    if (
      error instanceof RequestError &&
      (error.status === 404 || error.status === 405 || error.status === 501)
    ) {
      return { accounts: [], accountsUnavailable: true };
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
  const [spaces, terms, ledger, teachers, accountState] = await Promise.all([
    get('/spaces', SpaceListSchema),
    admin || teacher ? get('/semesters', SemesterListSchema) : [],
    ta ? [] : get('/ledger', LedgerRowsSchema),
    admin ? get('/teachers', TeacherOptionsSchema) : [],
    admin
      ? loadAccounts(signal)
      : Promise.resolve({ accounts: [] as AccountItem[], accountsUnavailable: false }),
  ]);
  const semesterId = terms.find((t) => t.id === termId)?.id ?? terms[0]?.id ?? '';
  const [budget, items] = await Promise.all([
    admin && semesterId ? get('/semesters/' + segment(semesterId), SemesterViewSchema) : undefined,
    Promise.all(
      spaces
        .filter((s) => !admin || s.semesterId === semesterId)
        .map(async (s) => {
          const path = '/spaces/' + segment(s.id);
          const [view, assignments, runs, submissions, supplements, roster] = await Promise.all([
            get(path, SpaceViewSchema),
            get(path + '/assignments', ExtendedAssignmentViewSchema.array()),
            teacher || user.role === 'STUDENT' ? get(path + '/runs', CampusRunSchema.array()) : [],
            teacher || user.role === 'STUDENT'
              ? get(path + '/submissions', SubmissionViewSchema.array())
              : [],
            user.role !== 'STUDENT' ? get(path + '/supplements', SupplementViewSchema.array()) : [],
            ta ? get(path + '/roster', TeachingRosterSchema) : [],
          ]);
          return { ...s, view, assignments, runs, submissions, supplements, roster };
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

export function createDraft(assignment?: Assignment) {
  const allowed = MODEL_CATALOG.filter(
    (m) =>
      assignment?.allowedModelIds.includes(m.id) &&
      (!assignment.isClassroomMode || m.classroomAllowed),
  );
  const model = (cat: Category) => allowed.find((m) => m.category === cat)?.id ?? '';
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
    modelGroup: 'img' as Category,
    previewStep: 0,
    source: '',
    imgModel: model('img'),
    vidModel: model('vid'),
    audModel: model('aud'),
  };
}
export type Draft = ReturnType<typeof createDraft>;
export function quote(draft: Draft, assignment: Assignment) {
  const steps = [
    { modelId: draft.imgModel, quantity: 1 },
    { modelId: draft.imgModel, quantity: 2 },
    { modelId: draft.vidModel, quantity: 1 },
    { modelId: draft.audModel, quantity: 1 },
  ].filter((s) => s.modelId && s.modelId !== 'none');
  const parts = steps.map((s) => {
    const model = MODEL_CATALOG.find((m) => m.id === s.modelId);
    if (
      !model ||
      !assignment.allowedModelIds.includes(model.id) ||
      (assignment.isClassroomMode && !model.classroomAllowed)
    )
      throw Error('MODEL_NOT_ALLOWED');
    return model.points * s.quantity;
  });
  return { steps, points: sumPoints(parts) };
}
export function generationIntent(spaceId: string, assignment: Assignment, d: Draft) {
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
  return SubmitRunSchema.parse({
    spaceId,
    assignmentId: assignment.id,
    prompt: [d.draft.trim(), ...notes.filter(([, v]) => v).map(([k, v]) => k + ' · ' + v)].join(
      '\n',
    ),
    steps: quote(d, assignment).steps,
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
