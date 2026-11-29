const MAX_BUFFER = 1_000_000;

/** The data of each server-sent event. Handles split chunks, split characters, CRLF and comments. */
export async function* sseData(body: AsyncIterable<Uint8Array>): AsyncGenerator<string, void> {
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  const take = function* (line: string) {
    const text = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (text === "") {
      if (data.length) yield data.join("\n");
      data = [];
    } else if (text.startsWith("data:")) {
      data.push(text.slice(text[5] === " " ? 6 : 5));
    }
  };
  for await (const part of body) {
    buffer += decoder.decode(part, { stream: true });
    let start = 0;
    let newline: number;
    while ((newline = buffer.indexOf("\n", start)) >= 0) {
      yield* take(buffer.slice(start, newline));
      start = newline + 1;
    }
    buffer = buffer.slice(start);
    if (buffer.length > MAX_BUFFER) throw new Error("SSE line too long");
  }
  buffer += decoder.decode();
  if (buffer) yield* take(buffer);
  if (data.length) yield data.join("\n");
}
