import { COPY, formatCopy } from '@campus-ai/shared';
import { syncState } from '../features/studio/studioGraphModel.js';
import { errorText, RequestError } from './http.js';
import type { studioDrafts } from './studio-board.js';
type Entry = ReturnType<ReturnType<typeof studioDrafts>['status']>;
export function renderDraftNotice(notice: HTMLElement, e: Entry) {
  notice.replaceChildren();
  function button(label: string, action: string) {
    const el = document.createElement('button');
    el.className = 'btn';
    el.type = 'button';
    el.dataset.a = action;
    el.textContent = label;
    notice.append(el);
  }
  if (e) appendMessages(notice, e, button);
  notice.hidden = !notice.hasChildNodes();
  notice.dataset.sync = notice.hidden ? syncState(e) : 'attention';
  notice.dataset.tone = e?.invalid || e?.conflict || e?.error ? 'error' : 'info';
  notice.setAttribute('role', notice.dataset.tone === 'error' ? 'alert' : 'status');
}
function appendMessages(
  notice: HTMLElement,
  e: NonNullable<Entry>,
  button: (label: string, action: string) => void,
) {
  const labels = COPY.campus.boards;
  if (e.invalid) notice.append(COPY.studioGraph.invalidDraft);
  if (e.conflict) {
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

    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = formatCopy(labels.remote, { version: remote.version });
    details.append(summary, preview);
    notice.append(COPY.errors.api.DRAFT_CHANGED, details);
    if (!e.invalid) button(labels.keepLocal, 'keepLocal');
    button(labels.keepRemote, 'keepRemote');
  } else if (e.error && !e.invalid) {
    const read = e.version === undefined;
    const denied = e.error instanceof RequestError && e.error.status === 403;
    notice.append(denied ? errorText(e.error) : read ? labels.readFailed : labels.saveError);
    button(read ? labels.retryRead : labels.retrySave, 'retryDraft');
  } else if (e.volatile && e.pending && !e.invalid) notice.append(labels.volatile);
}
