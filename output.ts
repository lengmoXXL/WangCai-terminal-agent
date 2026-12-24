import type { Terminal } from '@xterm/xterm';

const chunkBytes = 32 * 1024;
const highWater = 128 * 1024;
const lowWater = 32 * 1024;
const packetsPerFrame = 64;

type Frame = {
  id: number;
  packets: number;
  chunks: Uint8Array[];
  size: number;
  resume?: (drained?: Promise<void>) => void;
};

export function terminalOutput(term: Pick<Terminal, 'write' | 'reset' | 'resize'>) {
  let disposed = false;
  let unparsed = 0;
  // The socket reader waits for one threshold at a time, including zero before a reset.
  let waiting: { target: number; resolve: () => void } | undefined;
  const drainTo = (target: number) => {
    if (!disposed && unparsed > target) return new Promise<void>(resolve => { waiting = { target, resolve }; });
  };
  // xterm can yield only between writes. Both snapshots and complete OSC sequences can span megabytes.
  const write = async (data: Uint8Array) => {
    let at = 0;
    while (!disposed && at < data.length) {
      const bytes = data.subarray(at, at + Math.min(chunkBytes, highWater - unparsed));
      at += bytes.length;
      unparsed += bytes.length;
      term.write(bytes, () => {
        unparsed -= bytes.length;
        if (waiting && unparsed <= waiting.target) {
          waiting.resolve();
          waiting = undefined;
        }
      });
      if (unparsed >= highWater) await drainTo(lowWater);
    }
  };

  let frame: Frame | undefined;
  const flush = (batch: Frame) => {
    if (!batch.chunks.length) return;
    let bytes = batch.chunks[0];
    if (batch.chunks.length > 1) {
      bytes = new Uint8Array(batch.size);
      let at = 0;
      for (const chunk of batch.chunks) { bytes.set(chunk, at); at += chunk.length; }
    }
    batch.chunks.length = 0;
    batch.size = 0;
    return write(bytes);
  };

  const feed = (data: Uint8Array) => {
    if (!frame) {
      const id = requestAnimationFrame(() => {
        const batch = frame!;
        frame = undefined;
        const pause = flush(batch);
        batch.resume?.(pause);
      });
      frame = { id, packets: 0, chunks: [], size: 0 };
    }
    const batch = frame;
    batch.chunks.push(data);
    batch.size += data.length;
    // A stream of tiny packets can monopolize the UI thread without ever hitting the byte limit.
    if (++batch.packets >= packetsPerFrame) return new Promise<void>(resolve => { batch.resume = resolve; });
    if (batch.size >= chunkBytes || unparsed + batch.size >= highWater) return flush(batch);
  };

  const clear = () => {
    if (!frame) return;
    cancelAnimationFrame(frame.id);
    frame.resume?.();
    frame = undefined;
  };

  const replay = async (data: Uint8Array, cols: number, rows: number) => {
    // The snapshot replaces unsubmitted output. reset() leaves xterm's own write queue intact.
    clear();
    await drainTo(0);
    if (disposed) return;
    // The snapshot starts with ESC c, but resetting before resize avoids reflowing obsolete scrollback.
    term.reset();
    term.resize(cols, rows);
    await write(data);
    await drainTo(0);
  };

  return {
    feed, replay, clear,
    dispose() {
      disposed = true;
      clear();
      waiting?.resolve();
      waiting = undefined;
    },
  };
}
