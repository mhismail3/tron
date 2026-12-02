export const PROGRESS_SILENCE_MS = 10 * 60_000;

interface ProgressSignals { entry: string | undefined; toolOutput: string; checkins: number; cpuSeconds: number | undefined }

export class ProgressLiveness {
  private readonly operations = new Map<string, { mark: string; cpuSeconds: number | undefined; progressAt: number }>();

  silentSince(operationId: string, signals: ProgressSignals, now: number): string | undefined {
    const last = this.operations.get(operationId);
    const mark = JSON.stringify([signals.entry ?? null, signals.toolOutput, signals.checkins]);
    const cpuMoved = signals.cpuSeconds !== undefined && signals.cpuSeconds !== last?.cpuSeconds;
    if (!last || last.mark !== mark || cpuMoved) {
      this.operations.set(operationId, { mark, cpuSeconds: signals.cpuSeconds ?? last?.cpuSeconds, progressAt: now });
      return undefined;
    }
    return now - last.progressAt >= PROGRESS_SILENCE_MS ? new Date(last.progressAt).toISOString() : undefined;
  }

  forget(operationId: string): void { this.operations.delete(operationId); }
}
