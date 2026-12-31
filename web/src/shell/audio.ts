class SoundEngine {
  private ctx: AudioContext | null = null;
  private muted = false;

  unlock(): void {
    if (this.muted) return;
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        this.ctx = new AudioCtx();
      }
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
  }

  isMuted(): boolean {
    return this.muted;
  }

  vibrate(pattern: number | number[]): void {
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate(pattern);
      }
    } catch {
      // iOS Safari does not support navigator.vibrate
    }
  }

  private tone(
    freq: number,
    durationSec: number,
    type: OscillatorType = 'sine',
    gainPeak = 0.09,
    delaySec = 0,
    endFreq?: number
  ): void {
    if (this.muted || !this.ctx || this.ctx.state !== 'running') return;
    const now = this.ctx.currentTime + Math.max(0, delaySec);
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (endFreq !== undefined) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(40, endFreq), now + durationSec);
    }
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(gainPeak, now + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);
    osc.connect(gain);
    gain.connect(this.ctx.destination);
    osc.start(now);
    osc.stop(now + durationSec + 0.02);
  }

  playPinchHold(): void {
    this.unlock();
    this.tone(320, 0.06, 'sine', 0.05, 0, 420);
    this.vibrate(10);
  }

  playStitchMatch(delayMs = 0): void {
    this.unlock();
    const d = Math.max(0, delayMs) / 1000;
    this.tone(523.25, 0.18, 'triangle', 0.09, d);
    this.tone(659.25, 0.22, 'triangle', 0.08, d + 0.045);
    this.tone(1046.5, 0.28, 'sine', 0.07, d + 0.09);
    window.setTimeout(() => this.vibrate([16, 22, 28]), Math.max(0, delayMs));
  }

  playStitchReject(): void {
    this.unlock();
    this.tone(210, 0.1, 'sawtooth', 0.05, 0, 140);
    this.tone(160, 0.12, 'sawtooth', 0.05, 0.11, 110);
    this.vibrate([25, 30, 25]);
  }

  playPaddleHit(): void {
    this.tone(540, 0.07, 'triangle', 0.08, 0, 740);
    this.vibrate(12);
  }

  playWallBounce(): void {
    this.tone(310, 0.055, 'sine', 0.05, 0, 230);
  }

  playPortalCross(): void {
    this.tone(680, 0.09, 'sine', 0.035, 0, 960);
  }

  playGoal(): void {
    this.tone(440, 0.11, 'triangle', 0.08, 0);
    this.tone(554.37, 0.11, 'triangle', 0.08, 0.09);
    this.tone(659.25, 0.22, 'triangle', 0.09, 0.18);
    this.vibrate([30, 40, 50]);
  }
}

export const soundEngine = new SoundEngine();
