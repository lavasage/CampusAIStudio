import type {
  AiPollResult,
  AiProviderAdapter,
  AiSubmitRequest,
  FaultInjectionMode,
} from '@campus-ai/shared';
import { GatewayControls } from './controls.js';
import {
  completedTask,
  localTaskId,
  modality,
  Submissions,
  unitPrice,
  unknownTask,
  type UnitOutput,
} from './tasks.js';

function faultMode(value: string): FaultInjectionMode {
  switch (value) {
    case 'none':
    case 'timeout':
    case 'partial_failure':
    case 'duplicate_callback':
    case 'upstream_unknown':
      return value;
    default:
      throw new Error('Invalid AI mock fault mode');
  }
}

// Self-contained 16 × 16 PNG and single-frame VP8 fixtures for the worker's normal fetch path.
const imageFixture =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAABAAAAAQBPJcTWAAAAI0lEQVR4nGNkYKhnIAWwkKSaYVQDcYCFSHVwMKqBGEByKAEA5YIAvVQNCjsAAAAASUVORK5CYII=';
const videoFixture =
  'data:video/webm;base64,GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwH/////////EU2bdKtNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIG7TbuMU6uEElTDZ1OsggEI7AEAAAAAAABoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmlSrXsYMPQkBNgIRMYXZmV0GETGF2ZhZUrmvIrgEAAAAAAAA/14EBc8WIAAAAAAAAAAGcgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4Q7msoA4JCwgRC6gRCagQJVsIRVuYEBElTDZ6xzc6ljwItjxYgAAAAAAAAAAWfImEWjh0VOQ09ERVJEh4tMYXZjIGxpYnZweB9DtnW+54EAo7mBAACAcAIAnQEqEAAQAABHCIWFiJmEiAICAnWqAgy+BID+/43k//2eX/7PL/9nl/9nl/9x2Buu8QA=';

function mockOutput(request: AiSubmitRequest, id: string, index: number): UnitOutput {
  switch (modality(request.category)) {
    case 'text':
      return { text: `Mock: ${request.prompt}` };
    case 'embedding':
      return { embedding: [1, 0, index] };
    case 'image':
      return { artifactUrl: `${imageFixture}#${id}-${index}` };
    case 'video':
      return { artifactUrl: `${videoFixture}#${id}-${index}` };
  }
}

export type MockCallback = (result: AiPollResult) => void | Promise<void>;

export class MockAiProviderAdapter implements AiProviderAdapter {
  readonly provider = 'mock';
  private readonly submissions = new Submissions();
  private readonly tasks = new Map<
    string,
    {
      mode: FaultInjectionMode;
      phase: 'queued' | 'running' | 'reported';
      outcome: AiPollResult;
    }
  >();
  private readonly controls: GatewayControls;
  private readonly defaultMode: FaultInjectionMode;

  constructor(
    env: NodeJS.ProcessEnv = {},
    private readonly onCallback?: MockCallback,
  ) {
    this.controls = new GatewayControls(env);
    this.defaultMode = faultMode(env.AI_MOCK_FAULT_MODE ?? 'none');
  }

  submit(input: AiSubmitRequest) {
    return this.submissions.submit(input, async (request) => {
      const mode = faultMode(request.faultMode ?? this.defaultMode);
      // Unlisted mock models use a one-point fixture price; Ark requires an actual snapshot.
      const price = unitPrice(request, 1);
      const id = localTaskId(this.provider, request);
      const quantity = request.quantity ?? 1;
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100)
        throw new RangeError('Invalid delivery quantity');
      const outputs = Array.from({ length: quantity }, (_, i) => mockOutput(request, id, i + 1));
      if (mode === 'partial_failure') {
        // With an explicit order size, fail exactly the last requested unit. Without
        // one, the standalone fault fixture models a three-unit batch.
        if (request.quantity === undefined) outputs.push(mockOutput(request, id, 2));
        else outputs.pop();
        outputs.push({ errorCode: 'STEP_FAILED' });
      }
      let outcome: AiPollResult;
      if (mode === 'timeout') {
        outcome = {
          upstreamTaskId: id,
          status: 'TIMEOUT',
          errorCode: 'UPSTREAM_EXPIRED',
          receiptId: `${id}:final`,
          actualPoints: 0,
        };
      } else if (mode === 'upstream_unknown') {
        outcome = unknownTask(id);
      } else {
        outcome = completedTask(id, price, outputs);
      }
      this.controls.admit();
      this.tasks.set(id, { mode, phase: 'queued', outcome });
      return { upstreamTaskId: id, status: 'QUEUED', acceptedAt: new Date().toISOString() };
    });
  }

  async pollTask(upstreamTaskId: string): Promise<AiPollResult> {
    const task = this.tasks.get(upstreamTaskId);
    if (!task) return unknownTask(upstreamTaskId);
    if (task.phase === 'reported') return structuredClone(task.outcome);
    if (task.phase === 'queued') {
      task.phase = 'running';
      return { upstreamTaskId, status: 'RUNNING' };
    }
    task.phase = 'reported';
    if (task.outcome.status === 'SUCCEEDED') this.controls.succeeded();
    else this.controls.failed();
    if (this.onCallback && task.outcome.receiptId) {
      await this.onCallback(structuredClone(task.outcome));
      if (task.mode === 'duplicate_callback') await this.onCallback(structuredClone(task.outcome));
    }
    return structuredClone(task.outcome);
  }

  async cancelTask(upstreamTaskId: string) {
    const task = this.tasks.get(upstreamTaskId);
    if (!task || task.mode === 'upstream_unknown') return { cancelled: false };
    if (task.phase === 'reported') return { cancelled: task.outcome.errorCode === 'CANCELLED' };
    task.phase = 'reported';
    task.outcome = {
      upstreamTaskId,
      status: 'FAILED',
      receiptId: `${upstreamTaskId}:final`,
      errorCode: 'CANCELLED',
      actualPoints: 0,
    };
    return { cancelled: true };
  }
}
