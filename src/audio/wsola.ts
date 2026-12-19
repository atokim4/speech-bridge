/**
 * WSOLA time-stretch (Verhelst & Roelands 1993) for mono Int16 PCM: changes tempo by `speed` without changing
 * pitch. Each output frame is a Hann-windowed input frame placed every `hop` samples; its input position is the
 * nominal one (k * hop * speed) moved by up to `tolerance` samples to the offset whose waveform best matches the
 * natural continuation of the previous frame, so the overlap-add stays in phase.
 *
 * Streaming: push() returns the output samples that no later frame can touch; flush() returns the rest, trimmed
 * so the total length is round(inputLength / speed).
 */
export class Wsola {
  private readonly frame: number;
  private readonly hop: number;
  private readonly tolerance: number;
  private readonly window: Float32Array;
  private input = new Float32Array(0);
  /** Absolute input index of input[0]. */
  private inputStart = 0;
  private inputLength = 0;
  /** Overlap-add accumulator; acc[0] is output sample `outputStart`. */
  private acc: Float32Array;
  private outputStart = 0;
  private emitted = 0;
  private k = 0;
  /** Absolute input position where the previous frame was taken. */
  private previous = 0;

  readonly speed: number;

  constructor(speed: number, sampleRate = 24_000) {
    this.speed = speed;
    if (!(speed > 0 && speed <= 8)) throw new RangeError(`speed ${speed} out of range`);
    this.frame = Math.round(sampleRate * 0.02);
    this.hop = this.frame / 2;
    this.tolerance = Math.round(sampleRate * 0.004);
    this.window = new Float32Array(this.frame);
    for (let i = 0; i < this.frame; i++) this.window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / this.frame);
    this.acc = new Float32Array(this.frame * 4);
  }

  push(pcm: Int16Array): Int16Array {
    this.append(pcm);
    this.process(false);
    // Never emit past where the final length will end, since flush() can't take samples back.
    return this.drain(this.k * this.hop, Math.floor(this.inputLength / this.speed));
  }

  flush(): Int16Array {
    this.append(new Int16Array(this.frame + 2 * this.tolerance)); // silence so the tail frames can be read
    this.inputLength -= this.frame + 2 * this.tolerance;
    this.process(true);
    const total = Math.round(this.inputLength / this.speed);
    return this.drain(total, total);
  }

  private append(pcm: Int16Array): void {
    const live = this.input.length;
    const grown = new Float32Array(live + pcm.length);
    grown.set(this.input);
    for (let i = 0; i < pcm.length; i++) grown[live + i] = pcm[i]! / 32768;
    this.input = grown;
    this.inputLength += pcm.length;
  }

  /** Input sample at absolute index `i` (zero outside what we hold). */
  private at(i: number): number {
    const j = i - this.inputStart;
    return j >= 0 && j < this.input.length ? this.input[j]! : 0;
  }

  private process(final: boolean): void {
    const { frame, hop, tolerance } = this;
    const available = this.inputStart + this.input.length;
    while (true) {
      const nominal = Math.round(this.k * hop * this.speed);
      if (final ? nominal >= this.inputLength : nominal + tolerance + frame > available ||
        this.previous + hop + frame > available) break;
      let position = nominal;
      if (this.k > 0) {
        const template = this.previous + hop;
        let best = -Infinity;
        // Coarse search on every 2nd offset with every 2nd sample, then refine around the winner.
        const score = (offset: number, step: number) => {
          let dot = 0;
          let energy = 1e-9;
          for (let i = 0; i < frame; i += step) {
            const c = this.at(offset + i);
            dot += this.at(template + i) * c;
            energy += c * c;
          }
          return dot / Math.sqrt(energy);
        };
        let coarse = nominal;
        for (let d = -tolerance; d <= tolerance; d += 2) {
          const candidate = nominal + d;
          if (candidate < this.inputStart) continue;
          const s = score(candidate, 2);
          if (s > best) {
            best = s;
            coarse = candidate;
          }
        }
        best = -Infinity;
        for (let candidate = coarse - 1; candidate <= coarse + 1; candidate++) {
          if (candidate < this.inputStart) continue;
          const s = score(candidate, 1);
          if (s > best) {
            best = s;
            position = candidate;
          }
        }
      }
      this.addFrame(position, this.k * hop);
      this.previous = position;
      this.k++;
    }
    // Drop input no future frame can reach.
    const keepFrom = Math.min(Math.round(this.k * hop * this.speed) - tolerance, this.previous + hop) - 1;
    const drop = keepFrom - this.inputStart;
    if (drop > 0 && drop <= this.input.length) {
      this.input = this.input.slice(drop);
      this.inputStart += drop;
    }
  }

  private addFrame(inputPosition: number, outputPosition: number): void {
    const end = outputPosition + this.frame - this.outputStart;
    if (end > this.acc.length) {
      const grown = new Float32Array(Math.max(end, this.acc.length * 2));
      grown.set(this.acc);
      this.acc = grown;
    }
    const base = outputPosition - this.outputStart;
    for (let i = 0; i < this.frame; i++) this.acc[base + i]! += this.at(inputPosition + i) * this.window[i]!;
  }

  /** Emits output samples up to absolute index `until` (exclusive), capped at `limit`. */
  private drain(until: number, limit = Infinity): Int16Array {
    const end = Math.min(until, limit);
    const count = Math.max(0, end - this.emitted);
    const out = new Int16Array(count);
    for (let i = 0; i < count; i++) {
      const v = this.acc[this.emitted - this.outputStart + i] ?? 0;
      out[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32768)));
    }
    this.emitted += count;
    const shift = this.emitted - this.outputStart;
    if (shift > 0) {
      this.acc = this.acc.slice(shift);
      const grown = new Float32Array(Math.max(this.acc.length, this.frame * 4));
      grown.set(this.acc);
      this.acc = grown;
      this.outputStart = this.emitted;
    }
    return out;
  }
}
