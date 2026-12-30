import {
  COPY,
  type SessionUser,
  StudioRevisionSchema,
  TeachingSnapshotsSchema,
} from '@campus-ai/shared';
import { api, segment, RequestError } from './http.js';
import { draftCache } from './studio-cache.js';
import type { Draft } from './campus-data.js';
import { escapeHtml as esc } from './campus-data.js';

import {
  boardContent,
  initialDraft,
  canConfirmShare,
  canPrepareShare,
  draftVersion,
  reduceDraftState,
  same,
  type DraftEvent,
  type PersistedBoardDoc as Content,
} from '../state/studioBoardMachine.js';
export { boardContent };

const labels = COPY.campus.boards;
const url = (space: string, task: string) =>
  '/spaces/' + segment(space) + '/assignments/' + segment(task) + '/board';

class Entry {
  state = initialDraft();
  apply?: (doc: Content | undefined) => void;
  reading?: Promise<void>;
  writing?: Promise<boolean>;
  timer?: ReturnType<typeof setTimeout>;
  volatile?: boolean;
  constructor(
    readonly space: string,
    readonly task: string,
    readonly path: string,
    readonly key: string,
  ) {}
  dispatch(event: DraftEvent) {
    this.state = reduceDraftState(this.state, event);
  }
  get version() {
    return draftVersion(this.state);
  }
  get stored() {
    return 'remote' in this.state ? this.state.remote?.content : undefined;
  }
  get pending() {
    return this.state.kind === 'clean' ? undefined : this.state.pending;
  }
  get conflict() {
    return this.state.kind === 'conflict' ? this.state.remote : undefined;
  }
  get error() {
    return 'error' in this.state ? this.state.error : undefined;
  }
}

export function studioDrafts(
  signal: AbortSignal,
  user: SessionUser,
  onError: (error: unknown) => void,
  notify: () => void,
) {
  const entries = new Map<string, Entry>();
  const cache = draftCache(user);
  const options = { signal, expectedUser: user.userId };
  function get(space: string, task: string) {
    const path = url(space, task);
    let entry = entries.get(path);
    if (!entry) {
      entry = new Entry(space, task, path, cache.keyFor(space, task));
      entries.set(path, entry);
    }
    return entry;
  }

  cache.restore((space, task, state) => {
    get(space, task).state = state;
  });
  function persist(e: Entry) {
    e.volatile = !cache.persist(e.key, e.pending);
    notify();
  }
  function schedule(e: Entry) {
    clearTimeout(e.timer);
    if (!e.conflict) e.timer = setTimeout(() => void write(e).catch(onError), 550);
  }
  function read(e: Entry): Promise<void> {
    if (e.reading) return e.reading;
    if (e.version !== undefined) return Promise.resolve();
    e.dispatch({ type: 'load' });
    e.reading = api(e.path, StudioRevisionSchema.nullable(), options)
      .then((remote) => {
        if (signal.aborted) return;
        const pending = e.pending;
        e.dispatch({ type: 'loaded', remote });
        if (!pending) {
          if (remote) e.apply?.(remote.content);
        } else if (!e.pending) persist(e);
        else if (e.conflict) clearTimeout(e.timer);
        else if (!e.writing) schedule(e);
      })
      .catch((error) => {
        e.dispatch({ type: 'loadFailed', error });
        throw error;
      })
      .finally(() => {
        e.reading = undefined;
        notify();
      });
    return e.reading;
  }
  function load(space: string, task: string, apply: (content: Content | undefined) => void) {
    const e = get(space, task);
    const firstMount = !e.apply;
    const recovered = firstMount && e.pending;
    e.apply = apply;
    if (recovered) {
      // The edit was already queued before navigation. Revalidate the base
      // and write once without adding another debounce after the GET.
      // A failed logout may be the first time this cached entry is rendered.
      // Showing that edit must not retry it behind the student's decision dialog.
      if (!e.error && !e.conflict && !e.writing) void write(e).catch(onError);
      apply(recovered.content);
      return;
    }
    // A home-page logout can flush this entry before its editor ever mounted.
    // Bind the acknowledged content exactly once, never over a newer edit.
    if (firstMount && e.stored) apply(e.stored);
    else if (e.version === undefined && !e.reading && !e.error) void read(e).catch(onError);
  }

  function write(e: Entry, share?: { version: number; content: Content }) {
    clearTimeout(e.timer);
    // A failed request is reported to its caller. It cannot poison the next one.
    const previous = e.writing;
    async function send() {
      await read(e);
      if (signal.aborted) return false;
      if (e.conflict) throw new RequestError(409, 'DRAFT_CHANGED');
      const pending = e.pending;
      if (!pending && !share) return true;
      if (
        share &&
        (e.version !== share.version || !pending || !same(pending.content, share.content))
      )
        throw new RequestError(409, 'DRAFT_CHANGED');
      const content = share?.content ?? pending!.content;
      e.dispatch({ type: 'save' });
      const result = await api(e.path, StudioRevisionSchema, {
        ...options,
        body: { version: e.version, content, share: !!share },
      });
      if (signal.aborted) return false;
      e.dispatch({ type: 'saved', remote: result });
      persist(e);
      // A share acknowledges this revision even if a newer private edit is queued.
      return !!share || !e.pending;
    }
    const request = (previous ? previous.then(send, send) : send())
      .catch(async (error) => {
        e.dispatch({ type: 'saveFailed', error });
        if (
          !signal.aborted &&
          !e.conflict &&
          error instanceof RequestError &&
          error.code === 'DRAFT_CHANGED'
        ) {
          e.dispatch({ type: 'invalidate' });
          await read(e);
        }
        throw error;
      })
      .finally(() => {
        if (e.writing === request) e.writing = undefined;
        notify();
      });
    e.writing = request;
    notify();
    return request;
  }
  function queue(space: string, task: string, draft: Draft) {
    const e = get(space, task);
    e.dispatch({ type: 'edit', content: boardContent(draft) });
    persist(e);
    schedule(e);
  }
  async function save(space: string, task: string, draft: Draft) {
    const e = get(space, task);
    if (!e.pending && e.version === undefined) {
      await read(e);
      // Never replace a newly loaded document with the initial empty form.
      if (e.version) return false;
    }
    if (!e.pending) {
      e.dispatch({ type: 'edit', content: boardContent(draft) });
      persist(e);
    }
    return write(e);
  }
  function canShare(space: string, task: string) {
    const e = get(space, task);
    return canPrepareShare(e.state) && !e.reading && !e.writing;
  }
  async function prepareShare(space: string, task: string, draft: Draft) {
    const e = get(space, task);
    const changed = () => new RequestError(409, 'DRAFT_CHANGED');
    if (!canShare(space, task)) throw changed();
    const preview = boardContent(draft);
    // Finish a pending local edit before binding the confirmation to its revision.
    if (e.pending && !(await write(e))) throw changed();
    const version = e.version;
    if (version === undefined || !canShare(space, task) || !same(preview, boardContent(draft)))
      throw changed();
    // Legacy documents can omit optional fields. Sharing alone must not rewrite
    // that document with the editor's defaults or create a spurious revision.
    const content = e.stored ?? preview;
    return (current: Draft) => {
      if (
        !canShare(space, task) ||
        !canConfirmShare(e.state, version, preview, boardContent(current))
      )
        throw changed();
      e.dispatch({ type: 'edit', content });
      persist(e);
      return write(e, { version, content });
    };
  }
  async function resolve(space: string, task: string, local: boolean) {
    const e = get(space, task);
    if (!e.conflict || !e.pending) return false;
    const latest = e.conflict;
    if (local) {
      e.dispatch({ type: 'keepLocal' });
      persist(e);
      return write(e);
    }
    clearTimeout(e.timer);
    e.dispatch({ type: 'discard' });
    persist(e);
    e.apply?.(latest.content);
    return true;
  }
  async function flush() {
    const all = [...entries.values()];
    const results = await Promise.allSettled(
      all.map(async (e) => {
        clearTimeout(e.timer);
        await e.writing;
        if (e.pending) await write(e);
      }),
    );
    const failed = results.findIndex((r, i) => r.status === 'rejected' || all[i]?.pending);
    return all[failed];
  }
  function discard() {
    for (const e of entries.values()) {
      clearTimeout(e.timer);
      if (!e.pending) continue;
      // A failed sign-out leaves the editor mounted. Drop the rejected edit
      // from the live form and from inactive drafts as well as session storage.
      e.dispatch({ type: 'discard' });
      persist(e);
      e.apply?.(e.stored);
    }
  }
  signal.addEventListener(
    'abort',
    () => {
      for (const e of entries.values()) clearTimeout(e.timer);
      entries.clear();
    },
    { once: true },
  );
  return {
    load,
    save,
    canShare,
    prepareShare,
    queue,
    resolve,
    flush,
    discard,
    status: (space: string, task: string) => entries.get(url(space, task)),
    retry: (space: string, task: string) => write(get(space, task)),
  };
}

export async function teachingSnapshots(space: string, signal: AbortSignal) {
  const rows = await api(
    '/spaces/' + segment(space) + '/teaching-snapshots',
    TeachingSnapshotsSchema,
    { signal },
  );
  return (
    rows
      .map(({ author, at, assignment, source, content }) => {
        const title = source === 'SUBMISSION' ? labels.submitted : labels.shared;
        const fields = [
          content.styleRef,
          content.ratio,
          content.camera,
          content.narration,
          content.soundtrack,
          content.outputMode ? labels[content.outputMode] : '',
          content.outputMode === 'vid'
            ? ''
            : [content.imgModel, content.imgResolution].filter(Boolean).join(' '),
          content.outputMode === 'img'
            ? ''
            : [
                content.vidModel,
                content.vidResolution,
                content.vidDuration ? content.vidDuration + ' s' : '',
              ]
                .filter(Boolean)
                .join(' '),
          content.referenceAssetId ? labels.ref : '',
        ].filter(Boolean);
        return (
          '<details class="board-version"><summary>' +
          esc(
            title +
              ' · ' +
              author +
              ' · ' +
              assignment +
              ' · ' +
              new Date(at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }),
          ) +
          '</summary><p>' +
          esc(content.draft) +
          '</p><ol>' +
          content.shots
            .filter(Boolean)
            .map((s) => '<li>' + esc(s) + '</li>')
            .join('') +
          '</ol><small>' +
          esc(fields.join(' · ')) +
          '</small></details>'
        );
      })
      .join('') || '<p>' + esc(labels.empty) + '</p>'
  );
}
