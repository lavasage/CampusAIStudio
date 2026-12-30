import { useState } from 'react';
import { COPY, formatCopy } from '@campus-ai/shared';
import { assetUrl, type Draft } from '../../adapters/campus-data.js';
import type { projectMedia } from './studioGraphModel.js';
const t = COPY.studioGraph;
const paths = {
  script: 'M5 4h14v16H5z M8 9h8M8 13h6',
  img: 'M3 4h18v16H3z M3 17l6-6 4 4 3-3 5 5 M15 8h2',
  vid: 'M3 6h12v12H3z M15 10l6-4v12l-6-4z',
  aud: 'M3 10v4m4-8v12m5-15v18m5-15v12m4-8v4',
  asset: 'M3 4h18v16H3z M3 9h18M3 15h18M9 4v16M15 4v16',
};
export function nextShot(shots: string[]) {
  const empty = shots.findIndex((shot) => !shot.trim());
  return empty >= 0 ? empty : shots.length < 12 ? shots.length : -1;
}
export function insertPrompt(field: HTMLTextAreaElement, prompt: string) {
  const { value, selectionStart: start, selectionEnd: end } = field;
  const limit = field.maxLength > 0 ? field.maxLength : 8000;
  const candidate = value.slice(0, start) + prompt + value.slice(end);
  if (candidate.length > limit) return formatCopy(t.promptLimit, { limit });
  field.focus();
  field.setRangeText(prompt, start, end, 'end');
  field.dispatchEvent(new Event('input', { bubbles: true }));
  return '';
}
export function StudioNodeDock({ draft, edit }: { draft: Draft; edit: (index: number) => void }) {
  const next = nextShot(draft.shots);
  return (
    <div className="node-dock" role="group" aria-label={t.add}>
      {(['script', 'img', 'vid', 'aud', 'asset'] as const).map((kind) => (
        <button
          key={kind}
          type="button"
          data-a="pickNode"
          data-v={kind}
          aria-pressed={draft.node === kind}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24">
            <path d={paths[kind]} />
          </svg>
          {t[kind]}
        </button>
      ))}
      <button type="button" disabled={next < 0} onClick={() => edit(next)}>
        ＋ {t.shot}
      </button>
    </div>
  );
}
export function StudioMedia({
  assets,
  host,
}: {
  assets: ReturnType<typeof projectMedia>['assets'];
  host: HTMLElement;
}) {
  const [alert, setAlert] = useState('');
  const main = host.closest('main');
  function canReference(id: string) {
    const ref = main?.querySelector<HTMLSelectElement>('#referenceAsset');
    return ref && Array.from(ref.options).some((option) => option.value === id);
  }
  function reuse(id: string, prompt: string) {
    const ref = main?.querySelector<HTMLSelectElement>('#referenceAsset');
    if (ref && canReference(id)) {
      if (ref.disabled) return;
      ref.value = id;
      ref.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
    const field = main?.querySelector<HTMLTextAreaElement>('#prompt');
    if (!field) return;
    setAlert(insertPrompt(field, prompt));
  }
  return (
    <>
      {alert && <p role="alert">{alert}</p>}
      <div className="media-strip">
        <small>
          {t.assets} · {assets.length}
        </small>
        {assets.map(({ asset, run }) => {
          const image = asset.contentType.startsWith('image/');
          const label = canReference(asset.id) ? t.reference : t.apply;
          return (
            <button
              type="button"
              key={asset.id}
              title={label + ' · ' + run.prompt}
              aria-label={label + ' · ' + run.prompt}
              onClick={() => reuse(asset.id, run.prompt)}
            >
              {image ? (
                <img loading="lazy" src={assetUrl(asset.id, true)} alt="" />
              ) : asset.contentType.startsWith('video/') ? (
                COPY.campus.video
              ) : (
                COPY.campus.audio
              )}
            </button>
          );
        })}
      </div>
    </>
  );
}
