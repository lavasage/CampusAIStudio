import { COPY, type CampusRun } from '@campus-ai/shared';
import type { Draft } from '../../adapters/campus-data.js';
const t = COPY.studioGraph;
export function zoomLevel(value: number) {
  return Math.min(2, Math.max(0.3, value));
}
export function projectMedia(runs: CampusRun[], task: string) {
  const current = runs
    .filter((r) => r.assignmentId === task)
    .sort((a, b) => Date.parse(b.enqueuedAt) - Date.parse(a.enqueuedAt));
  const assets = current
    .filter((r) => ['SUCCEEDED', 'PARTIAL_SUCCEEDED'].includes(r.status))
    .flatMap((run) => run.nodes.flatMap((n) => n.assets.map((asset) => ({ asset, run }))));
  return { latest: current[0], assets };
}
export function graphModel(
  d: Pick<Draft, 'draft' | 'shots' | 'ratio' | 'camera'>,
  media: ReturnType<typeof projectMedia>,
) {
  const { assets, latest } = media;
  const image = assets.find((x) => x.asset.contentType.startsWith('image/'));
  const video = assets.find((x) => x.asset.contentType.startsWith('video/'));
  return [
    { kind: 'script', label: t.script, text: d.draft || d.shots.find(Boolean) },
    {
      kind: 'img',
      label: t.frame,
      text: image?.run.prompt || d.shots.filter(Boolean).join(' · '),
      image: image?.asset.id,
    },
    {
      kind: 'vid',
      label: t.motion,
      text: video?.run.prompt || [d.camera, d.ratio].join(' · '),
      video: video?.asset.id,
    },
    {
      kind: 'delivery',
      label: t.delivery,
      text: latest && COPY.campus.runStatus[latest.status],
      id: latest?.id,
    },
  ] as const;
}

export function syncState(entry?: { pending: unknown; version: number | undefined }) {
  if (entry?.pending) return 'pending';
  return entry?.version === undefined ? 'loading' : 'saved';
}
