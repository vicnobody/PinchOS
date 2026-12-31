export interface NtpSampleInput {
  clientT0Ms: number;
  serverT1Ms: number;
  serverT2Ms: number;
  clientT3Ms: number;
}

export interface NtpSample {
  rttMs: number;
  offsetMs: number;
  recordedAtMs: number;
}

export function computeNtpSample(input: NtpSampleInput): NtpSample {
  const { clientT0Ms: t0, serverT1Ms: t1, serverT2Ms: t2, clientT3Ms: t3 } = input;
  const rttMs = Math.max(0, (t3 - t0) - (t2 - t1));
  const offsetMs = ((t1 - t0) + (t2 - t3)) / 2;
  return {
    rttMs,
    offsetMs,
    recordedAtMs: t3,
  };
}

/**
 * Tracks lowest-RTT sliding window (n = 8) and returns the median offsetMs,
 * per Pinch OS Spec §2.
 */
export class NtpClockSync {
  private readonly maxHistory: number;
  private readonly bestWindowSize: number;
  private samples: NtpSample[] = [];
  private offsetMs = 0;
  private rttMs = 0;

  constructor(options?: { maxHistory?: number; bestWindowSize?: number }) {
    this.maxHistory = options?.maxHistory ?? 16;
    this.bestWindowSize = options?.bestWindowSize ?? 8;
  }

  record(input: NtpSampleInput): NtpSample {
    const sample = computeNtpSample(input);
    this.samples.push(sample);
    if (this.samples.length > this.maxHistory) {
      this.samples.shift();
    }
    this.recompute();
    return sample;
  }

  private recompute(): void {
    if (this.samples.length === 0) return;
    const sortedByRtt = [...this.samples].sort((a, b) => a.rttMs - b.rttMs);
    const best = sortedByRtt.slice(0, Math.min(this.bestWindowSize, sortedByRtt.length));
    const offsets = best.map((s) => s.offsetMs).sort((a, b) => a - b);
    const mid = Math.floor(offsets.length / 2);
    this.offsetMs =
      offsets.length % 2 === 1
        ? offsets[mid]
        : (offsets[mid - 1] + offsets[mid]) / 2;

    const rtts = best.map((s) => s.rttMs);
    const rMid = Math.floor(rtts.length / 2);
    this.rttMs =
      rtts.length % 2 === 1
        ? rtts[rMid]
        : (rtts[rMid - 1] + rtts[rMid]) / 2;
  }

  getOffsetMs(): number {
    return this.offsetMs;
  }

  getRttMs(): number {
    return this.rttMs;
  }

  sampleCount(): number {
    return this.samples.length;
  }

  syncedNow(localMs: number): number {
    return localMs + this.offsetMs;
  }

  reset(): void {
    this.samples = [];
    this.offsetMs = 0;
    this.rttMs = 0;
  }
}
