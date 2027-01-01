import type { GraphState } from '../ia/workspace.js';
import { StudioBranches, type Branch } from './StudioBranches.js';
import { useLayoutEffect, useReducer, useState } from 'react';
import { createPortal } from 'react-dom';
import { COPY } from '@campus-ai/shared';
import type { Space, Draft } from '../../adapters/campus-data.js';
import { projectMedia } from './studioGraphModel.js';
import { StudioCanvasBar } from './StudioCanvasBar.js';
import { StudioNodeGraph } from './StudioNodeGraph.js';
import { StudioLinks } from './StudioLinks.js';
import { StudioMedia } from './StudioNodeDock.js';

type Props = {
  host: HTMLElement;
  space: Space;
  draft: Draft;
  task: string;
  graph: GraphState;
  edit: (index: number) => void;
  draw: () => void;
};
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
export function StudioShell({ host, space, draft, task, edit, draw, graph }: Props) {
  const [list, showList] = useState(graph.list);
  function setList(next: boolean) {
    graph.list = next;
    showList(next);
  }
  const [nodes, showNodes] = useState<Branch[]>(graph.nodes);
  function update(next: Branch[]) {
    graph.nodes = next;
    showNodes(next);
  }
  const sync = useBoard(host);
  const media = projectMedia(space.runs, task);
  const title = space.assignments.find((a) => a.id === task)?.title || space.name;
  useLayoutEffect(() => {
    if (!list) draw();
  }, [host, list, draw]);
  return createPortal(
    <section className="graph-panel">
      <StudioLinks host={host} />
      <StudioCanvasBar title={title} list={list} setList={setList} sync={sync} />
      {task && (
        <StudioBranches
          key={draft.outputMode}
          draft={draft}
          nodes={nodes}
          update={update}
          host={host}
          edit={edit}
        />
      )}
      <div className="graph-body">
        <StudioNodeGraph draft={draft} media={media} list={list} edit={edit} />
      </div>
      <StudioMedia assets={media.assets} host={host} />
    </section>,
    host,
  );
}
