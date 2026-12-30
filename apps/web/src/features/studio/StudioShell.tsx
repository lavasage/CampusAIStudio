import { StudioBranches, type Branch } from './StudioBranches.js';
import { useLayoutEffect, useReducer, useState } from 'react';
import { createPortal } from 'react-dom';
import { COPY } from '@campus-ai/shared';
import type { Space, Draft } from '../../adapters/campus-data.js';
import { projectMedia } from './studioGraphModel.js';
import { StudioCanvasBar } from './StudioCanvasBar.js';
import { StudioNodeGraph } from './StudioNodeGraph.js';
import { StudioNodeDock, StudioMedia } from './StudioNodeDock.js';

type Props = { host: HTMLElement; space: Space; draft: Draft; task: string; draw: () => void };
function useBoard(host: HTMLElement) {
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const main = host.closest('main');
  const notice = main?.querySelector<HTMLElement>('#draft-notice');
  useLayoutEffect(() => {
    const observer = new MutationObserver(refresh);
    if (notice) observer.observe(notice, { attributes: true, attributeFilter: ['data-sync'] });
    const root = main?.closest('.campus-workspace');
    root?.addEventListener('input', refresh);
    return () => {
      observer.disconnect();
      root?.removeEventListener('input', refresh);
    };
  }, [main, notice]);
  const state = notice?.dataset.sync as keyof typeof COPY.studioGraph.sync | undefined;
  return state ? COPY.studioGraph.sync[state] : '';
}
export function StudioShell({ host, space, draft, task, draw }: Props) {
  const [list, setList] = useState(false);
  const [nodes, update] = useState<Branch[]>([]);
  const sync = useBoard(host);
  const media = projectMedia(space.runs, task);
  const title = space.assignments.find((a) => a.id === task)?.title || space.name;
  useLayoutEffect(() => {
    if (!list) draw();
  }, [host, list, draw]);
  function edit(index: number) {
    const main = host.closest('main');
    main?.querySelector<HTMLButtonElement>('[data-a="studioMod"][data-v="script"]')?.click();
    main?.querySelector<HTMLInputElement>('[data-shot="' + index + '"]')?.focus();
  }
  return createPortal(
    <section className="graph-panel">
      <StudioCanvasBar title={title} list={list} setList={setList} sync={sync} />
      {task && (
        <StudioBranches draft={draft} nodes={nodes} update={update} host={host} edit={edit} />
      )}
      <div className="graph-body">
        <StudioNodeDock draft={draft} edit={edit} />
        <StudioNodeGraph draft={draft} media={media} list={list} edit={edit} />
      </div>
      <StudioMedia assets={media.assets} host={host} />
      <button
        type="button"
        className="inspect-link"
        onClick={() =>
          (
            host.closest('main')?.querySelector<HTMLElement>('#prompt') ??
            host.closest('main')?.querySelector<HTMLElement>('#assignPick')
          )?.focus()
        }
      >
        {COPY.studioGraph.inspect} ↗
      </button>
    </section>,
    host,
  );
}
