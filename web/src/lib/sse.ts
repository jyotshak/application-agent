/**
 * Minimal SSE frame parser over a `ReadableStream<Uint8Array>` — the API server streams
 * `event: X\ndata: Y\n\n` frames from `POST /apply` and `POST /candidates/refresh`.
 *
 * Ported unchanged from the retired Expo client (Phase 7): it only ever touched standard
 * web APIs (`ReadableStream`, `TextDecoder`), so nothing here was React Native-specific.
 * The browser's native `fetch` gives a real `response.body` stream, which is why `api.ts`
 * no longer needs `expo/fetch`.
 */

export interface SSEFrame {
  event: string;
  data: string;
}

/** Calls `onFrame` for each complete SSE frame as it arrives. Resolves when the stream ends. */
export async function readSSE(body: ReadableStream<Uint8Array>, onFrame: (frame: SSEFrame) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    // Frames are separated by a blank line; a frame may still be arriving mid-chunk.
    let boundary = buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const rawFrame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);

      let event = 'message';
      const dataLines: string[] = [];
      for (const line of rawFrame.split('\n')) {
        if (line.startsWith('event:')) event = line.slice('event:'.length).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice('data:'.length).trimStart());
      }
      if (dataLines.length > 0) onFrame({ event, data: dataLines.join('\n') });

      boundary = buffer.indexOf('\n\n');
    }
  }
}
