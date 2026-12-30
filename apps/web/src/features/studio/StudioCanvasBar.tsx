import { COPY } from '@campus-ai/shared';
const t = COPY.studioGraph;
export function StudioCanvasBar({
  title,
  list,
  setList,
  sync,
}: {
  title: string;
  list: boolean;
  setList: (value: boolean) => void;
  sync: string;
}) {
  return (
    <div className="graph-bar">
      <strong title={title}>{title}</strong>
      {sync && <small className="sync-state">{sync}</small>}
      <div className="graph-switch">
        {[t.graph, t.list].map((label, i) => (
          <button
            type="button"
            key={label}
            aria-pressed={list === !!i}
            onClick={() => setList(!!i)}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="graph-zoom" hidden={list}>
        <button type="button" aria-label={t.out} data-a="zoomOut">
          −
        </button>
        <button type="button" data-zoom-reset aria-label={t.reset} title={t.reset}>
          <output id="zoomLabel" aria-label={t.zoom}>
            100%
          </output>
        </button>
        <button type="button" aria-label={t.in} data-a="zoomIn">
          +
        </button>
        <button type="button" data-a="zoomFit">
          {t.fit}
        </button>
      </div>
    </div>
  );
}
