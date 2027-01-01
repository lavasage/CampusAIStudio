import { COPY } from '@campus-ai/shared';
import { assetUrl, type Draft } from '../../adapters/campus-data.js';
import { graphModel, type projectMedia } from './studioGraphModel.js';
const t = COPY.studioGraph;
export function StudioNodeGraph({
  draft,
  media,
  list,
  edit,
}: {
  draft: Draft;
  media: ReturnType<typeof projectMedia>;
  list: boolean;
  edit: (index: number) => void;
}) {
  if (list)
    return (
      <div className="shot-list">
        {draft.shots.map((shot, i) => (
          <button type="button" key={i} onClick={() => edit(i)}>
            <b>{String(i + 1).padStart(2, '0')}</b>
            <span>{shot || t.empty}</span>
            <small>{t.edit}</small>
          </button>
        ))}
      </div>
    );
  return (
    <div className="canvas-board" tabIndex={0} aria-label={t.pan}>
      <div className="node-flow">
        <svg viewBox="0 0 440 300" aria-hidden="true">
          <path d="M190 65 C225 65 215 65 250 65 M345 130 C345 155 320 145 320 170 M250 235 C218 235 222 235 190 235" />
        </svg>
        {graphModel(draft, media).map((node, i) => {
          const delivery = node.kind === 'delivery';
          return (
            <button
              type="button"
              key={node.kind}
              className="flow-tile"
              data-a={delivery ? (node.id ? 'task' : undefined) : 'pickNode'}
              data-v={delivery ? node.id : node.kind}
              aria-pressed={delivery ? undefined : draft.node === node.kind}
              onClick={
                delivery && !node.id
                  ? (event) =>
                      event.currentTarget
                        .closest('main')
                        ?.querySelector('.inspector-panel')
                        ?.scrollIntoView({ block: 'center' })
                  : undefined
              }
            >
              <strong>
                <b>{String(i + 1).padStart(2, '0')}</b>
                {node.label}
              </strong>
              {node.kind === 'img' && node.image && <img alt="" src={assetUrl(node.image, true)} />}
              {node.kind === 'vid' && node.video && (
                <video muted playsInline preload="metadata" src={assetUrl(node.video, true)} />
              )}
              <span>{node.text || t.empty}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
