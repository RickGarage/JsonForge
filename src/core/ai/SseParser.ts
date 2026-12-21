/**
 * Incremental parser for Server-Sent Events.
 *
 * Streams arrive in arbitrary chunks; a JSON payload can be split in the
 * middle of a line. The parser buffers until a full event is available and
 * hands back the `data` strings only.
 */
export class SseParser {
  private buffer = "";
  private dataLines: string[] = [];

  /** Feeds a chunk of text; returns the data payloads of completed events. */
  public push(chunk: string): string[] {
    this.buffer += chunk;
    const out: string[] = [];
    let newline = this.buffer.indexOf("\n");
    while (newline !== -1) {
      let line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this.handleLine(line, out);
      newline = this.buffer.indexOf("\n");
    }
    return out;
  }

  /** Flushes whatever is left when the stream closes without a final blank line. */
  public flush(): string[] {
    const out: string[] = [];
    if (this.buffer.length > 0) {
      const line = this.buffer.endsWith("\r") ? this.buffer.slice(0, -1) : this.buffer;
      this.buffer = "";
      this.handleLine(line, out);
    }
    this.dispatch(out);
    return out;
  }

  private handleLine(line: string, out: string[]): void {
    if (line === "") {
      this.dispatch(out);
      return;
    }
    // Comments start with a colon and carry no payload.
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") this.dataLines.push(value);
    // `event`, `id` and `retry` fields are not needed for chat completions.
  }

  private dispatch(out: string[]): void {
    if (this.dataLines.length === 0) return;
    out.push(this.dataLines.join("\n"));
    this.dataLines = [];
  }
}

/** Parses a complete non-streaming or streaming SSE body. */
export function parseSseText(text: string): string[] {
  const parser = new SseParser();
  return [...parser.push(text), ...parser.flush()];
}
