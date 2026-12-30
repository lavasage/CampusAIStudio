import { COPY } from '@campus-ai/shared';
import type { Draft } from '../../adapters/campus-data.js';

const t = COPY.studioGraph;
const kinds = ['script', 'img', 'vid', 'aud', 'shot'] as const;
export type Branch = (typeof kinds)[number];
type Props = {
  draft: Draft;
  nodes: Branch[];
  update: (nodes: Branch[]) => void;
  host: HTMLElement;
  edit: (index: number) => void;
};
export function StudioBranches({ draft, nodes, update, host, edit }: Props) {
  const values = {
    script: draft.draft,
    img: draft.imgResolution || draft.styleRef,
    vid: draft.camera,
    aud: draft.narration,
    shot: draft.shots.filter(Boolean).join(' · '),
  };
  function open(kind: Branch) {
    if (kind === 'shot') {
      edit(
        Math.max(
          0,
          draft.shots.findIndex((shot) => !shot.trim()),
        ),
      );
      return;
    }
    const main = host.closest('main');
    host.querySelector<HTMLButtonElement>('.node-dock [data-v="' + kind + '"]')?.click();
    const selector = {
      script: '#prompt',
      img: '.model-card:not(:disabled)',
      vid: '[data-a="setCamera"]',
      aud: '#narration',
    }[kind];
    main?.querySelector<HTMLElement>(selector)?.focus();
  }
  return (
    <div className="branch-row">
      <select
        value=""
        aria-label={t.add}
        disabled={nodes.length === kinds.length}
        onChange={(e) => {
          const kind = kinds.find((k) => k === e.target.value);
          if (kind && !nodes.includes(kind)) {
            update([...nodes, kind]);
            open(kind);
          }
        }}
      >
        <option value="" disabled>
          ＋ {t.add}
        </option>
        {kinds.map((kind) => (
          <option key={kind} value={kind} disabled={nodes.includes(kind)}>
            {t[kind]}
          </option>
        ))}
      </select>
      {nodes.map((kind) => (
        <div className="branch" key={kind}>
          <button type="button" onClick={() => open(kind)}>
            <b>{t[kind]}</b>
            {values[kind] || t.empty}
          </button>
          <button
            type="button"
            aria-label={t.remove + ' · ' + t[kind]}
            onClick={() => update(nodes.filter((n) => n !== kind))}
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
