import { StudioBoardSchema, type StudioRevisionSchema } from '@campus-ai/shared';

export type PersistedBoardDoc = ReturnType<typeof StudioBoardSchema.parse>;
type Revision = ReturnType<typeof StudioRevisionSchema.parse>;
export type TransientStudioUi = {
  studioMod: string;
  node: string;
  modelGroup: 'img' | 'vid' | 'aud';
  previewStep: number;
  source: string;
};

export function createStudioUi(modelGroup: TransientStudioUi['modelGroup']): TransientStudioUi {
  return { studioMod: 'canvas', node: 'img', modelGroup, previewStep: 0, source: '' };
}

type EditorDoc = Omit<Required<PersistedBoardDoc>, 'outputMode'> & { outputMode: string };
export function boardContent(d: EditorDoc): PersistedBoardDoc {
  const { draft, shots, styleRef, lockStyle, camera, ratio, narration, soundtrack } = d;
  return StudioBoardSchema.parse({
    draft,
    shots,
    styleRef,
    lockStyle,
    camera,
    ratio,
    narration,
    soundtrack,
    outputMode: d.outputMode,
    referenceAssetId: d.referenceAssetId,
    imgModel: d.imgModel,
    vidModel: d.vidModel,
    audModel: d.audModel,
    imgResolution: d.imgResolution,
    vidResolution: d.vidResolution,
    vidDuration: d.vidDuration,
  });
}

// Keep the current panel and preview position, but never inherit a continuation
// reference or missing optional fields from the abandoned document.
export function restoreBoard(
  defaults: EditorDoc & TransientStudioUi,
  content: PersistedBoardDoc | undefined,
  routed: boolean,
) {
  const doc = { ...boardContent(defaults), ...content };
  if (routed && doc.outputMode === 'all') {
    doc.outputMode = doc.imgModel ? 'img' : 'vid';
    doc.referenceAssetId = '';
  }
  const { modelGroup, source } = createStudioUi(
    doc.outputMode === 'img' || doc.outputMode === 'vid' ? doc.outputMode : defaults.modelGroup,
  );
  return { ...doc, modelGroup, source };
}

export type Pending = { base: number | undefined; content: PersistedBoardDoc };
// Cached edits are untrusted until a GET confirms both access and version.
export function cachedDraft(key: string, value: string | null) {
  const [space, task] = JSON.parse(key);
  if (typeof space !== 'string' || typeof task !== 'string' || !space || !task) return;
  if (JSON.stringify([space, task]) !== key || !value) return;
  const { content, base } = JSON.parse(value);
  if (base !== undefined && (!Number.isSafeInteger(base) || base < 0)) return;
  return { space, task, state: initialDraft({ base, content: StudioBoardSchema.parse(content) }) };
}

export function initialDraft(pending?: Pending): DraftState {
  return { kind: 'idle', pending };
}

type Unverified = { pending: Pending | undefined };
type Verified = { remote: Revision | null };
type Modified = Verified & { pending: Pending };
export type DraftState =
  | ({ kind: 'idle' } & Unverified)
  | ({ kind: 'loading'; error: unknown } & Unverified)
  | ({ kind: 'load_failed'; error: unknown } & Unverified)
  | ({ kind: 'clean' } & Verified)
  | ({ kind: 'dirty' } & Modified)
  | ({ kind: 'saving'; error: unknown } & Modified)
  | ({ kind: 'save_failed'; error: unknown } & Modified)
  | { kind: 'conflict'; remote: Revision; pending: Pending };

export type DraftEvent =
  | { type: 'load' }
  | { type: 'loaded'; remote: Revision | null }
  | { type: 'loadFailed'; error: unknown }
  | { type: 'edit'; content: PersistedBoardDoc }
  | { type: 'save' }
  | { type: 'saved'; remote: Revision }
  | { type: 'saveFailed'; error: unknown }
  | { type: 'invalidate' }
  | { type: 'keepLocal' }
  | { type: 'discard' };

export const same = (a: PersistedBoardDoc, b: PersistedBoardDoc) =>
  JSON.stringify(a) === JSON.stringify(b);
export function draftVersion(state: DraftState) {
  return 'remote' in state ? (state.remote?.version ?? 0) : undefined;
}
export function canPrepareShare(state: DraftState) {
  return state.kind === 'clean' || state.kind === 'dirty';
}
export function canConfirmShare(
  state: DraftState,
  version: number,
  preview: PersistedBoardDoc,
  current: PersistedBoardDoc,
) {
  return state.kind === 'clean' && draftVersion(state) === version && same(preview, current);
}

function reconcile(pending: Pending | undefined, remote: Revision | null): DraftState {
  if (!pending || (remote && same(pending.content, remote.content)))
    return { kind: 'clean', remote };
  if (remote && pending.base !== remote.version) return { kind: 'conflict', pending, remote };
  return { kind: 'dirty', pending, remote };
}

function edit(state: DraftState, content: PersistedBoardDoc): DraftState {
  const pending = {
    base: state.kind === 'clean' ? draftVersion(state) : state.pending?.base,
    content,
  };
  switch (state.kind) {
    case 'clean':
      return { kind: 'dirty', remote: state.remote, pending };
    case 'idle':
    case 'loading':
    case 'load_failed':
    case 'dirty':
    case 'saving':
    case 'save_failed':
    case 'conflict':
      return { ...state, pending };
  }
}

function discard(state: DraftState): DraftState {
  switch (state.kind) {
    case 'idle':
    case 'loading':
    case 'load_failed':
      return { ...state, pending: undefined };
    case 'clean':
    case 'saving':
      return state;
    case 'dirty':
    case 'conflict':
    case 'save_failed':
      return { kind: 'clean', remote: state.remote };
  }
}

function acknowledge(state: DraftState, remote: Revision): DraftState {
  if (state.kind !== 'saving') return state;
  if (same(state.pending.content, remote.content)) return { kind: 'clean', remote };
  return {
    kind: 'dirty',
    remote,
    pending: { base: remote.version, content: state.pending.content },
  };
}

function beginLoad(state: DraftState): DraftState {
  if (state.kind !== 'idle' && state.kind !== 'load_failed') return state;
  return {
    kind: 'loading',
    pending: state.pending,
    error: state.kind === 'load_failed' ? state.error : undefined,
  };
}
function beginSave(state: DraftState): DraftState {
  if (state.kind !== 'dirty' && state.kind !== 'save_failed') return state;
  return {
    ...state,
    kind: 'saving',
    error: state.kind === 'save_failed' ? state.error : undefined,
  };
}

export function reduceDraftState(state: DraftState, event: DraftEvent): DraftState {
  switch (event.type) {
    case 'load':
      return beginLoad(state);
    case 'loaded':
      return state.kind === 'loading' ? reconcile(state.pending, event.remote) : state;
    case 'loadFailed':
      return state.kind === 'loading'
        ? { ...state, kind: 'load_failed', error: event.error }
        : state;
    case 'edit':
      return edit(state, event.content);
    case 'save':
      return beginSave(state);
    case 'saved':
      return acknowledge(state, event.remote);
    case 'saveFailed':
      return state.kind === 'saving'
        ? { ...state, kind: 'save_failed', error: event.error }
        : state;
    case 'invalidate':
      return invalidate(state);
    case 'keepLocal':
      return keepLocal(state);
    case 'discard':
      return discard(state);
  }
}

// A rejected compare-and-set needs a fresh GET, never an automatic rebase.
function invalidate(state: DraftState): DraftState {
  if (!('remote' in state) || state.kind === 'conflict') return state;
  return { kind: 'idle', pending: state.kind === 'clean' ? undefined : state.pending };
}
function keepLocal(state: DraftState): DraftState {
  if (state.kind !== 'conflict') return state;
  return {
    kind: 'dirty',
    remote: state.remote,
    pending: { ...state.pending, base: state.remote.version },
  };
}
