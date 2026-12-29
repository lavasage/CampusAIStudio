import {
  COPY,
  StudioBoardSchema,
  StudioRevisionSchema,
  TeachingSnapshotsSchema,
} from '@campus-ai/shared';
import { api, segment, RequestError } from './http.js';
import type { Draft } from './campus-data.js';
import { escapeHtml as esc } from './campus-data.js';

const labels = COPY.campus.boards;
const url = (space: string, task: string) =>
  '/spaces/' + segment(space) + '/assignments/' + segment(task) + '/board';
export function boardContent(d: Draft) {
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

type Entry = {
  version: number;
  ready?: Promise<void>;
  writes: Promise<void>;
  modified: boolean;
  dirty: number;
  timer?: ReturnType<typeof setTimeout>;
};

export function studioDrafts(signal: AbortSignal, onError: (error: unknown) => void) {
  const revisions = new Map<string, Entry>();
  function get(path: string): Entry {
    if (!revisions.has(path))
      revisions.set(path, { version: 0, modified: false, dirty: 0, writes: Promise.resolve() });
    return revisions.get(path)!;
  }
  function load(
    space: string,
    task: string,
    apply: (doc: ReturnType<typeof boardContent>) => void,
  ) {
    const path = url(space, task),
      entry = get(path);
    if (entry.ready) return;
    entry.ready = api(path, StudioRevisionSchema.nullable(), { signal }).then((result) => {
      if (!result) return;
      if (entry.modified) throw new RequestError(409, 'DRAFT_CHANGED');
      entry.version = result.version;
      apply(result.content);
    });
    void entry.ready.catch((e) => {
      if (!signal.aborted) onError(e);
    });
  }
  function save(space: string, task: string, draft: Draft, share = false) {
    const path = url(space, task),
      entry = get(path);
    clearTimeout(entry.timer);
    const content = boardContent(draft),
      revision = entry.dirty;
    const write = entry.writes.then(async () => {
      await entry.ready;
      if (signal.aborted) return;
      const result = await api(path, StudioRevisionSchema, {
        body: { version: entry.version, content, share },
        signal,
      });
      entry.version = result.version;
      if (entry.dirty === revision) entry.modified = false;
    });
    entry.writes = write.catch(() => {});
    return write;
  }
  function queue(space: string, task: string, draft: Draft) {
    const entry = get(url(space, task));
    entry.modified = true;
    entry.dirty++;
    clearTimeout(entry.timer);
    const snapshot = { ...draft, shots: [...draft.shots] };
    entry.timer = setTimeout(() => {
      void Promise.resolve()
        .then(() => save(space, task, snapshot))
        .catch(onError);
    }, 550);
  }
  signal.addEventListener(
    'abort',
    () => {
      for (const v of revisions.values()) clearTimeout(v.timer);
      revisions.clear();
    },
    { once: true },
  );
  return { load, save, queue };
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
