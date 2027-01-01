import { generationQueueName, patrolQueueName } from '@campus-ai/api/worker';

export const QUEUE_NAMES = {
  AI_GENERATION: generationQueueName,
  OUTBOX_RELAY: 'campus-ai-outbox-relay',
  TIMEOUT_PATROL: patrolQueueName,
} as const;

export const DEFAULT_JOB_OPTIONS = {
  attempts: 5,
  backoff: {
    type: 'exponential' as const,
    delay: 2_000,
  },
  removeOnComplete: { count: 1_000 },
  removeOnFail: { count: 5_000 },
};

export const TIMEOUT_PATROL_THRESHOLD_MS = 30 * 60 * 1_000;
