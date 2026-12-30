import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { nextShot } from './StudioNodeDock.js';
import { COPY, formatCopy } from '@campus-ai/shared';
import { modules, type Draft } from '../../adapters/campus-data.js';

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
      {alert && <ModeConflict host={host} alert={alert} />}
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
        <button type="button" disabled={nextShot(draft.shots) < 0} onClick={() => open('shot')}>
          ＋ {t.shot}
        </button>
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

const conflictId = 'studio-mode-conflict';

export function ModeConflict({ host, alert }: { host: HTMLElement; alert: string }) {
  const outputMode = host.closest('main')?.querySelector<HTMLElement>('#outputMode');
  const field = outputMode?.parentElement;
  useEffect(() => {
    if (!outputMode || !field) return;
    const previous = outputMode.getAttribute('aria-describedby');
    const ids = new Set(previous?.split(/\s+/).filter(Boolean));
    ids.add(conflictId);
    outputMode.setAttribute('aria-describedby', [...ids].join(' '));
    field.scrollIntoView?.({ block: 'nearest' });
    return () => {
      if (previous === null) outputMode.removeAttribute('aria-describedby');
      else outputMode.setAttribute('aria-describedby', previous);
    };
  }, [outputMode, field]);
  const notice = (
    <p id={conflictId} className="mode-conflict-alert" role="alert">
      {alert}
    </p>
  );
  return field ? createPortal(notice, field) : notice;
}

export function openBranch(host: HTMLElement, mode: string, kind: Exclude<Branch, 'shot'>) {
  const main = host.closest('main');
  if ((mode === 'img' || mode === 'vid') && kind !== 'script' && kind !== mode) {
    const outputMode = main?.querySelector<HTMLElement>('#outputMode');
    outputMode?.focus();
    if (outputMode?.nextElementSibling?.id === conflictId)
      outputMode.parentElement?.scrollIntoView?.({ block: 'nearest' });
    return formatCopy(t.modeConflict, { mode: COPY.campus.boards[mode] });
  }
  focusModule(main, kind);
  return '';
}

function focusModule(main: HTMLElement | null, kind: Exclude<Branch, 'shot'>) {
  const module = modules.find((item) => item[2] === kind);
  main
    ?.querySelector<HTMLButtonElement>('[data-a="studioMod"][data-v="' + module?.[0] + '"]')
    ?.click();
  const selector = {
    script: '#prompt',
    img: '.model-card:not(:disabled)',
    vid: '[data-a="setCamera"]',
    aud: '#narration',
  }[kind];
  main?.querySelector<HTMLElement>(selector)?.focus();
}
