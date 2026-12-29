import { describe, expect, it } from 'vitest';
import { COPY, type CampusRun } from '@campus-ai/shared';
import type { Space } from '../adapters/campus-data.js';
import { DEFAULT_SPACE_POLICY } from '../adapters/contracts.js';
import { RequestError } from '../adapters/http.js';
import { AppealsPanel, describeOrder } from './AppealsPanel.js';

const sampleRun: CampusRun = {
  id: 'run-internal-pk-9988',
  assignmentId: 'asgn-internal-pk-7766',
  studentId: 'user-internal-pk-5544',
  status: 'PARTIAL_SUCCEEDED',
  billingUnit: 'PER_STEP',
  frozenPoints: 15,
  settledPoints: 45,
  prompt: 'Courtyard rain reflection in 35mm anamorphic lighting',
  enqueuedAt: '2027-01-12T06:30:00.000Z',
  nodes: [
    {
      id: 'node-internal-1',
      stepIndex: 0,
      modelId: 'seedream-5.5',
      status: 'SUCCEEDED',
      assets: [],
    },
    {
      id: 'node-internal-2',
      stepIndex: 1,
      modelId: 'seedance-2.0',
      status: 'FAILED',
      assets: [],
    },
  ],
};

const sampleSpace: Space = {
  id: 'space-internal-pk-1122',
  name: 'Film Visual Lab',
  semesterId: 'sem-1',
  type: 'PROJECT',
  status: 'ACTIVE',
  canManage: false,
  policy: DEFAULT_SPACE_POLICY,
  groups: [],
  groupsUnavailable: false,
  assistants: [],
  assistantsUnavailable: true,
  view: {
    id: 'space-internal-pk-1122',
    name: 'Film Visual Lab',
    type: 'PROJECT',
  },
  assignments: [
    {
      id: 'asgn-internal-pk-7766',
      title: 'Sequence Shot 01',
      allowedModelIds: ['seedream-5.5', 'seedance-2.0'],
      billingUnit: 'PER_STEP',
      isOpen: true,
      isClassroomMode: false,
    },
  ],
  runs: [sampleRun],
  submissions: [],
  roster: [],
  supplements: [],
};

describe('AppealsPanel order description and error copy', () => {
  it('exports AppealsPanel component and formats order summary without leaking internal primary keys', () => {
    expect(typeof AppealsPanel).toBe('function');
    const summary = describeOrder(sampleSpace, sampleRun);
    expect(summary.spaceName).toBe('Film Visual Lab');
    expect(summary.taskName).toBe('Sequence Shot 01');
    expect(summary.statusLabel).toBe(COPY.campus.runStatus.PARTIAL_SUCCEEDED);
    expect(summary.settlementText).toContain('45');
    expect(summary.settlementText).toContain('15');
    expect(summary.digest).toContain('Courtyard rain reflection');

    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain('run-internal-pk-9988');
    expect(serialized).not.toContain('asgn-internal-pk-7766');
    expect(serialized).not.toContain('user-internal-pk-5544');
    expect(serialized).not.toContain('space-internal-pk-1122');
    expect(serialized).not.toContain('node-internal-1');
  });

  it('provides explicit non-auto-refund guidance and translates all appeal API errors', () => {
    expect(COPY.campus.appeals.noAutoRefundHint).toBeTruthy();
    expect(COPY.campus.appeals.feeReviewBlockHint).toBeTruthy();
    for (const code of [
      'APPEAL_EXISTS',
      'APPEAL_NOT_ACCEPTED',
      'APPEAL_RESOLVED',
      'FEE_REVIEW_PENDING',
    ] as const) {
      expect(new RequestError(409, code).message).toBe(COPY.errors.api[code]);
    }
  });
});
