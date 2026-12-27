/** Newline-delimited UTF-8 on the local socket. Scan only incoming bytes.
 * Pack fragments into fixed blocks so one-byte writes cannot exhaust the heap
 * with per-chunk metadata. Check the active limit before retaining each slice. */
export class AiFrames {
  private blocks: Buffer[] = [];
  private bytes = 0;

  *read(chunk: Buffer | string, maximum: () => number) {
    const data = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    const block = 64 * 1024;
    let start = 0;
    while (start < data.length) {
      const at = data.indexOf(10, start);
      const end = at < 0 ? data.length : at;
      if (this.bytes + end - start > maximum()) throw new Error("AI frame exceeds size limit");
      if (at >= 0 && !this.bytes) {
        yield data.toString("utf8", start, end);
        start = at + 1;
        continue;
      }
      while (start < end) {
        const offset = this.bytes % block;
        if (!offset) this.blocks.push(Buffer.allocUnsafe(block));
        const copied = data.copy(this.blocks[this.blocks.length - 1], offset, start, end);
        start += copied;
        this.bytes += copied;
      }
      if (at < 0) return;
      const { bytes } = this;
      const frame = this.blocks.length === 1 ? this.blocks[0] : Buffer.concat(this.blocks, bytes);
      this.blocks = [];
      this.bytes = 0;
      yield frame.toString("utf8", 0, bytes);
      start = at + 1;
    }
  }
}
