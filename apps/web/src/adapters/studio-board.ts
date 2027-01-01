import { type SessionUser, StudioRevisionSchema } from '@campus-ai/shared';
import { api, segment, RequestError } from './http.js';
import { draftCache } from './studio-cache.js';
import type { Draft } from './campus-data.js';
export { teachingSnapshots } from './teaching-snapshots.js';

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

const url = (space: string, task: string) =>
  '/spaces/' + segment(space) + '/assignments/' + segment(task) + '/board';

class Entry {
  state = initialDraft();
  apply?: (doc: Content | undefined) => void;
  reading?: Promise<void>;
  writing?: Promise<boolean>;
  timer?: ReturnType<typeof setTimeout>;
  volatile?: boolean;
  invalid = false;
  edit(draft: Draft) {
    try {
      this.dispatch({ type: 'edit', content: boardContent(draft) });
      this.invalid = false;
    } catch {
      this.invalid = true;
    }
    return !this.invalid;
  }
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

function entryLookup(entries: Map<string, Entry>, cache: ReturnType<typeof draftCache>) {
  return function get(space: string, task: string) {
    const path = url(space, task);
    let entry = entries.get(path);
    if (!entry) {
      entry = new Entry(space, task, path, cache.keyFor(space, task));
      entries.set(path, entry);
    }
    return entry;
  };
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
  const get = entryLookup(entries, cache);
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
          if (remote && !e.invalid) e.apply?.(remote.content);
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
      if (!pending && !share) return !e.invalid;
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
      return !!share || (!e.pending && !e.invalid);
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
    if (!e.edit(draft)) return notify();
    persist(e);
    schedule(e);
  }
  async function save(space: string, task: string, draft: Draft) {
    const e = get(space, task);
    if (e.invalid) return false;
    if (!e.pending && e.version === undefined) {
      await read(e);
      // Never replace a newly loaded document with the initial empty form.
      if (e.version) return false;
    }
    if (!e.pending) {
      if (!e.edit(draft)) {
        notify();
        return false;
      }
      persist(e);
    }
    return write(e);
  }
  function canShare(space: string, task: string) {
    const e = get(space, task);
    return !e.invalid && canPrepareShare(e.state) && !e.reading && !e.writing;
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
    e.invalid = false;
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
    const failed = results.findIndex(
      (r, i) => r.status === 'rejected' || all[i]?.pending || all[i]?.invalid,
    );
    return all[failed];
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
    discard: () => discard(entries, persist),
    status: (space: string, task: string) => entries.get(url(space, task)),
    release: (key: string) => {
      const [space, task] = JSON.parse(key);
      const e = entries.get(url(space, task));
      if (e && !e.writing && !e.pending) {
        e.apply = undefined;
        entries.delete(e.path);
      }
    },
    retry: (space: string, task: string) => write(get(space, task)),
  };
}

function discard(entries: Map<string, Entry>, persist: (e: Entry) => void) {
  for (const e of entries.values()) {
    clearTimeout(e.timer);
    if (!e.pending && !e.invalid) continue;
    e.invalid = false;
    // A failed sign-out leaves the editor mounted. Drop the rejected edit
    // from the live form and from inactive drafts as well as session storage.
    e.dispatch({ type: 'discard' });
    persist(e);
    e.apply?.(e.stored);
  }
}
