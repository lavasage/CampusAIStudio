import { COPY, type CampusRun } from '@campus-ai/shared';
type Run = Pick<CampusRun, 'id' | 'status'>;
type Phase = Run['status'];
const completed = new Set<Phase>(['SUCCEEDED', 'FAILED', 'PARTIAL_SUCCEEDED', 'CANCELLED']);

// Only transitions observed while the canvas is inactive create unread results.
export class CanvasActivity {
  private previous = new Map<string, Phase>();
  private unread = new Map<string, Phase>();
  private live: Phase | undefined;
  update(runs: readonly Run[], active: boolean) {
    const next = new Map<string, Phase>();
    this.live = undefined;
    for (const { id, status } of runs) {
      next.set(id, status);
      if (!completed.has(status)) {
        this.live ??= status;
        this.unread.delete(id);
      } else if (!active && this.previous.has(id) && this.previous.get(id) !== status) {
        this.unread.set(id, status);
      }
    }
    for (const id of this.unread.keys()) if (!next.has(id)) this.unread.delete(id);
    this.previous = next;
    if (active) this.read();
  }
  read() {
    this.unread.clear();
  }
  get label() {
    const phases = new Set(this.unread.values());
    const result = phases.has('FAILED')
      ? COPY.workspace.runFailed
      : phases.has('PARTIAL_SUCCEEDED')
        ? COPY.campus.runStatus.PARTIAL_SUCCEEDED
        : phases.has('SUCCEEDED')
          ? COPY.workspace.ready
          : phases.has('CANCELLED')
            ? COPY.campus.runStatus.CANCELLED
            : '';
    return [result, this.live && COPY.campus.runStatus[this.live]].filter(Boolean).join(' · ');
  }
}
