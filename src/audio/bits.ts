/** MSB-first bit writer used by the FLAC encoder. */
export class BitWriter {
  private bytes: Uint8Array;
  private length = 0;
  private acc = 0;
  private accBits = 0;

  constructor(initialBytes = 4096) {
    this.bytes = new Uint8Array(initialBytes);
  }

  /** Writes the low `count` bits of `value` (count 0..32). */
  write(value: number, count: number): void {
    if (count > 24) {
      this.write(Math.floor(value / 2 ** 16) & 0xffff, count - 16);
      this.write(value & 0xffff, 16);
      return;
    }
    this.acc = (this.acc << count) | (value & ((1 << count) - 1));
    this.accBits += count;
    while (this.accBits >= 8) {
      this.accBits -= 8;
      this.pushByte((this.acc >>> this.accBits) & 0xff);
    }
    this.acc &= (1 << this.accBits) - 1;
  }

  /** `zeros` zero bits followed by a one (FLAC's unary for Rice quotients). */
  unary(zeros: number): void {
    while (zeros >= 24) {
      this.write(0, 24);
      zeros -= 24;
    }
    this.write(1, zeros + 1);
  }

  alignToByte(): void {
    if (this.accBits > 0) this.write(0, 8 - this.accBits);
  }

  get byteLength(): number {
    return this.length;
  }

  /** Bytes written so far; call `alignToByte()` first. */
  view(): Uint8Array {
    return this.bytes.subarray(0, this.length);
  }

  private pushByte(byte: number): void {
    if (this.length === this.bytes.length) {
      const grown = new Uint8Array(this.bytes.length * 2);
      grown.set(this.bytes);
      this.bytes = grown;
    }
    this.bytes[this.length++] = byte;
  }
}
