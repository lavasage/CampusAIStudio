import { expect, it } from 'vitest';
import {
  boardContent,
  cachedDraft,
  canConfirmShare,
  canPrepareShare,
  createStudioUi,
  draftVersion,
  initialDraft,
  reduceDraftState as reduce,
  restoreBoard,
  type DraftEvent,
  type DraftState,
  type PersistedBoardDoc,
} from './studioBoardMachine.js';

const doc: PersistedBoardDoc = {
  draft: 'cloud',
  shots: ['one'],
  styleRef: '',
  lockStyle: true,
  camera: '',
  ratio: '16:9',
  narration: '',
  soundtrack: '',
};
const content = { ...doc, draft: 'private' };
const remote = { version: 1, content: doc, updatedAt: '2026-12-30T00:00:00Z' };
const receipt = { ...remote, version: 2, content };
const pending = { base: 1, content };
const error = new Error('503');
type Kind = DraftState['kind'];
const states = {
  idle: initialDraft(),
  loading: { kind: 'loading', pending: undefined, error: undefined },
  load_failed: { kind: 'load_failed', pending, error },
  clean: { kind: 'clean', remote },
  dirty: { kind: 'dirty', remote, pending },
  saving: { kind: 'saving', remote, pending, error: undefined },
  save_failed: { kind: 'save_failed', remote, pending, error },
  conflict: { kind: 'conflict', remote: receipt, pending: { base: 1, content: doc } },
} satisfies Record<Kind, DraftState>;
const events = {
  load: { type: 'load' },
  loaded: { type: 'loaded', remote },
  loadFailed: { type: 'loadFailed', error },
  edit: { type: 'edit', content },
  save: { type: 'save' },
  saved: { type: 'saved', remote: receipt },
  saveFailed: { type: 'saveFailed', error },
  invalidate: { type: 'invalidate' },
  keepLocal: { type: 'keepLocal' },
  discard: { type: 'discard' },
} satisfies { [K in DraftEvent['type']]: Extract<DraftEvent, { type: K }> };

// Only these pairs accept the action. Every other pair must return the same object.
const accepted: Record<DraftEvent['type'], Partial<Record<Kind, Kind>>> = {
  load: { idle: 'loading', load_failed: 'loading' },
  loaded: { loading: 'clean' },
  loadFailed: { loading: 'load_failed' },
  edit: {
    idle: 'idle',
    loading: 'loading',
    load_failed: 'load_failed',
    clean: 'dirty',
    dirty: 'dirty',
    saving: 'saving',
    save_failed: 'save_failed',
    conflict: 'conflict',
  },
  save: { dirty: 'saving', save_failed: 'saving' },
  saved: { saving: 'clean' },
  saveFailed: { saving: 'save_failed' },
  invalidate: { clean: 'idle', dirty: 'idle', saving: 'idle', save_failed: 'idle' },
  keepLocal: { conflict: 'dirty' },
  discard: {
    idle: 'idle',
    loading: 'loading',
    load_failed: 'load_failed',
    dirty: 'clean',
    save_failed: 'clean',
    conflict: 'clean',
  },
};
for (const state of Object.values(states)) {
  it.each(Object.values(events))(state.kind + ' × $type', (event) => {
    const before = structuredClone(state);
    const result = reduce(state, event);
    const expected = accepted[event.type][state.kind];
    if (expected) {
      expect(result.kind).toBe(expected);
      expect(result).not.toBe(state);
    } else expect(result).toBe(state);
    expect(state).toEqual(before);
    expect(canPrepareShare(result)).toBe(['clean', 'dirty'].includes(result.kind));
    if (event.type === 'edit') expect(result).toMatchObject({ pending: { content } });
    if (event.type === 'discard' && state.kind !== 'saving')
      expect(result).not.toHaveProperty('pending.content');
  });
}

it('R01 / S01 retries a failed read without publishing or losing typed shots', () => {
  const failed = reduce(reduce(states.loading, events.edit), events.loadFailed);
  expect(failed).toMatchObject({ kind: 'load_failed', error, pending: { content } });
  expect(draftVersion(failed)).toBeUndefined();
  const retry = reduce(failed, events.load);
  expect(canConfirmShare(retry, 0, content, content)).toBe(false);
  const dirty = reduce(retry, { type: 'loaded', remote: null });
  expect(draftVersion(dirty)).toBe(0);
  expect(dirty).toMatchObject({ kind: 'dirty', pending: { content } });
  expect(reduce(reduce(dirty, events.save), events.saved)).toEqual({
    kind: 'clean',
    remote: receipt,
  });
});

it('R02 delayed first read and stale writes require an explicit conflict choice', () => {
  const conflict = reduce(reduce(states.loading, events.edit), events.loaded);
  expect(conflict).toMatchObject({
    kind: 'conflict',
    pending: { base: undefined, content },
    remote,
  });
  expect(reduce(conflict, events.save)).toBe(conflict);
  expect(reduce(conflict, events.keepLocal)).toEqual(states.dirty);
  expect(reduce(conflict, events.discard)).toEqual(states.clean);
  const stale = reduce(states.saving, events.invalidate);
  const newer = { ...remote, version: 3 };
  const reloaded = reduce(reduce(stale, events.load), { type: 'loaded', remote: newer });
  expect(reloaded).toEqual({ kind: 'conflict', pending, remote: newer });
  expect(reduce(reloaded, events.keepLocal)).toMatchObject({ pending: { base: 3, content } });
});

it.each([
  [1, doc, 'clean'],
  [1, content, 'dirty'],
  [0, content, 'conflict'],
  [undefined, content, 'conflict'],
] as const)('S03 restored base %s and %j must be revalidated', (base, cached, kind) => {
  const entry = cachedDraft('["s","t"]', JSON.stringify({ base, content: cached }));
  expect(entry?.state).toEqual(initialDraft({ base, content: cached }));
  const state = entry!.state;
  expect(reduce(state, events.save)).toBe(state);
  expect(reduce(reduce(state, events.load), events.loaded).kind).toBe(kind);
});
it('S03 rejects forged cache metadata and transient fields', () => {
  expect(cachedDraft('["s","t"]', JSON.stringify({ base: -1, content }))).toBeUndefined();
  expect(() =>
    cachedDraft('["s","t"]', JSON.stringify({ content: { ...doc, source: 'run' } })),
  ).toThrow();
});

it('S04 / T07 resets legacy fields and source without replacing panel navigation', () => {
  const defaults = {
    ...createStudioUi('img'),
    ...doc,
    outputMode: 'all',
    imgModel: 'image',
    vidModel: 'video',
    audModel: 'audio',
    imgResolution: '',
    vidResolution: '',
    vidDuration: '',
    referenceAssetId: '',
  };
  const editor = {
    ...defaults,
    source: 'run',
    studioMod: 'script',
    modelGroup: 'vid',
    vidDuration: '12',
    referenceAssetId: 'old',
  };
  expect(boardContent(editor)).not.toHaveProperty('source');
  Object.assign(editor, restoreBoard(defaults, doc, false));
  expect(editor).toEqual({ ...defaults, studioMod: 'script' });
  expect(restoreBoard(defaults, { ...doc, referenceAssetId: 'old' }, true)).toMatchObject({
    outputMode: 'img',
    referenceAssetId: '',
    source: '',
  });
});

it('T02 / N02 partial logout flush preserves the successful board and restores the rejected one on discard', () => {
  const a = reduce(states.saving, events.saved);
  const b = reduce(states.saving, events.saveFailed);
  expect(a).toEqual({ kind: 'clean', remote: receipt });
  expect(b).toEqual(states.save_failed);
  expect(reduce(reduce(b, events.save), events.saved)).toEqual(a);
  const restored = reduce(b, events.discard);
  expect(restored).toEqual(states.clean);
  expect(reduce(restored, events.save)).toBe(restored);
  expect(reduce(restored, { type: 'edit', content: doc })).toMatchObject({
    pending: { base: 1, content: doc },
  });
  expect(reduce(a, events.discard)).toBe(a);
});

it('T08 share consent binds the preview and version, late acknowledgement keeps new private work', () => {
  expect(canConfirmShare(states.clean, 1, doc, doc)).toBe(true);
  expect(canConfirmShare(states.clean, 0, doc, doc)).toBe(false);
  expect(canConfirmShare(states.clean, 1, doc, content)).toBe(false);
  const newer = { ...doc, shots: ['two'] };
  const edited = reduce(states.saving, { type: 'edit', content: newer });
  const next = reduce(edited, events.saved);
  expect(next).toEqual({ kind: 'dirty', remote: receipt, pending: { base: 2, content: newer } });
  expect(canConfirmShare(next, 2, newer, newer)).toBe(false);
});
