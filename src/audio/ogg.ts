import { crc32Ogg } from "./crc.ts";

/** Packs packets into Ogg pages (RFC 3533) for one logical stream. */
export class OggWriter {
  private sequence = 0;
  private segments: number[] = [];
  private body: Uint8Array[] = [];
  private bodyBytes = 0;
  private started = false;

  private readonly serial: number;

  constructor(serial: number) {
    this.serial = serial;
  }

  /** Queues a packet; returns pages that filled up (255 lacing values or ~8 KB). */
  packet(data: Uint8Array): Uint8Array[] {
    const pages: Uint8Array[] = [];
    let remaining = data.length;
    let offset = 0;
    // A packet is laced as floor(n/255) 255s and one final value < 255 (0 when n is a multiple of 255).
    while (true) {
      const lace = Math.min(255, remaining);
      this.segments.push(lace);
      remaining -= lace;
      if (lace === 255 && this.segments.length === 255) {
        // Page is full in the middle of a packet: flush with granule -1 (no packet ends on it).
        this.body.push(data.subarray(offset, data.length - remaining));
        offset = data.length - remaining;
        pages.push(this.page(-1n, false, true));
        continue;
      }
      if (lace < 255) break;
    }
    this.body.push(data.subarray(offset));
    this.bodyBytes += data.length - offset;
    return pages;
  }

  private pendingContinued = false;

  /** Writes the queued packets as one page ending at `granule`. */
  flush(granule: bigint, eos = false): Uint8Array[] {
    if (this.segments.length === 0 && !eos) return [];
    return [this.page(granule, eos, false)];
  }

  get queuedBytes(): number {
    return this.bodyBytes;
  }

  get queuedSegments(): number {
    return this.segments.length;
  }

  private page(granule: bigint, eos: boolean, packetContinues: boolean): Uint8Array {
    const bodyLength = this.body.reduce((n, part) => n + part.length, 0);
    const page = new Uint8Array(27 + this.segments.length + bodyLength);
    const view = new DataView(page.buffer);
    page.set([0x4f, 0x67, 0x67, 0x53], 0); // "OggS"
    page[4] = 0;
    page[5] = (this.pendingContinued ? 0x01 : 0) | (this.started ? 0 : 0x02) | (eos ? 0x04 : 0);
    view.setBigInt64(6, granule, true);
    view.setUint32(14, this.serial, true);
    view.setUint32(18, this.sequence++, true);
    page[26] = this.segments.length;
    page.set(this.segments, 27);
    let offset = 27 + this.segments.length;
    for (const part of this.body) {
      page.set(part, offset);
      offset += part.length;
    }
    view.setUint32(22, crc32Ogg(page), true);
    this.started = true;
    this.segments = [];
    this.body = [];
    this.bodyBytes = 0;
    this.pendingContinued = packetContinues;
    return page;
  }
}
