import { it, expect } from 'vitest';
import { COPY, type CampusRun } from '@campus-ai/shared';
import { graphModel, projectMedia, zoomLevel, syncState } from './studioGraphModel.js';
const draft = { draft: '', shots: ['', 'Wide'], camera: 'Pan', ratio: '16:9' };
const run: CampusRun = {
  id: 'first',
  assignmentId: 'a',
  studentId: 's',
  prompt: 'Sky',
  status: 'SUCCEEDED',
  billingUnit: 'PER_STEP',
  frozenPoints: 0,
  settledPoints: 1,
  enqueuedAt: '2026-12-01T00:00:00Z',
  nodes: [
    {
      id: 'n',
      modelId: 'm',
      stepIndex: 0,
      status: 'SUCCEEDED',
      assets: [{ id: 'p', contentType: 'image/png', byteLength: '200' }],
    },
  ],
};
it('bounds zoom and preserves intermediate values', () => {
  expect([0.1, 1, 1.2, 3].map(zoomLevel)).toEqual([0.3, 1, 1.2, 2]);
});
it('shows draft shots without fabricating deliveries', () => {
  const graph = graphModel(draft, projectMedia([run], 'other'));
  expect(graph[0].text).toBe('Wide');
  expect(graph[1].image).toBeUndefined();
  expect(graph[3].id).toBeUndefined();
});
it('keeps the last usable frame while a new run is in progress', () => {
  const media = projectMedia(
    [
      run,
      { ...run, id: 'new', status: 'RUNNING', enqueuedAt: '2026-12-02T00:00:00Z' },
      { ...run, assignmentId: 'b' },
    ],
    'a',
  );
  const graph = graphModel({ ...draft, draft: 'Script' }, media);
  expect(media.assets).toHaveLength(1);
  expect(graph[0].text).toBe('Script');
  expect(graph[1].image).toBe('p');
  expect(graph[3].text).toBe(COPY.campus.runStatus.RUNNING);
  expect(graph[3].id).toBe('new');
});

it('never labels unread or pending drafts as synchronized', () => {
  expect(syncState()).toBe('loading');
  expect(syncState({ version: 0, pending: {} })).toBe('pending');
  expect(syncState({ version: 0, pending: undefined })).toBe('saved');
});
