import { useState } from 'react';
import { nextShot } from './StudioNodeDock.js';
import { COPY, formatCopy } from '@campus-ai/shared';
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
  const [alert, setAlert] = useState('');
  function open(kind: Branch) {
    if (kind === 'shot') {
      setAlert('');
      return edit(Math.max(0, nextShot(draft.shots)));
    }
    setAlert(openBranch(host, draft.outputMode, kind));
  }
  return (
    <>
      {alert && <p role="alert">{alert}</p>}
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
    </>
  );
}
export function openBranch(host: HTMLElement, mode: string, kind: Exclude<Branch, 'shot'>) {
  const main = host.closest('main');
  if ((mode === 'img' || mode === 'vid') && kind !== 'script' && kind !== mode) {
    main?.querySelector<HTMLElement>('#outputMode')?.focus();
    return formatCopy(t.modeConflict, { mode: COPY.campus.boards[mode] });
  }
  host.querySelector<HTMLButtonElement>('.node-dock [data-v="' + kind + '"]')?.click();
  const selector = {
    script: '#prompt',
    img: '.model-card:not(:disabled)',
    vid: '[data-a="setCamera"]',
    aud: '#narration',
  }[kind];
  main?.querySelector<HTMLElement>(selector)?.focus();
  return '';
}
