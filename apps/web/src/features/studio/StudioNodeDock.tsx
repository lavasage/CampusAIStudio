import { useState } from 'react';
import { COPY, formatCopy } from '@campus-ai/shared';
import { assetUrl } from '../../adapters/campus-data.js';
import type { projectMedia } from './studioGraphModel.js';
const t = COPY.studioGraph;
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
