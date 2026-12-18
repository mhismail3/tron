export const PROGRESS_SILENCE_MS = 10 * 60_000;
const CHECKIN_SILENCE_MS = 30 * 60_000;

interface ProgressSignals { entry: string | undefined; toolOutput: string; checkedInAt: number; wokeAt: number; cpuSeconds: number | undefined }

export class ProgressLiveness {
  private readonly operations = new Map<string, { mark: string; cpuSeconds: number | undefined; progressAt: number; busySince: number }>();

  silentSince(operationId: string, signals: ProgressSignals, now: number): string | undefined {
    const last = this.operations.get(operationId);
    const mark = JSON.stringify([signals.entry ?? null, signals.toolOutput, signals.checkedInAt]);
    const cpuMoved = signals.cpuSeconds !== undefined && signals.cpuSeconds !== last?.cpuSeconds;
    const state = !last || last.mark !== mark || cpuMoved
      ? { mark, cpuSeconds: signals.cpuSeconds ?? last?.cpuSeconds, progressAt: now, busySince: last?.busySince ?? now } : last;
    this.operations.set(operationId, state);
    if (now - state.progressAt >= PROGRESS_SILENCE_MS) return new Date(state.progressAt).toISOString();
    return now - Math.max(signals.checkedInAt, signals.wokeAt, state.busySince) >= CHECKIN_SILENCE_MS ? new Date(signals.checkedInAt).toISOString() : undefined;
  }

  forget(operationId: string): void { this.operations.delete(operationId); }
}
