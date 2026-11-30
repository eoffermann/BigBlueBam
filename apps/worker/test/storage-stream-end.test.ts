import { describe, it, expect, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { createInMemoryStorageDriver, type StorageDriver } from '@bigbluebam/storage';

// #510: streamObject resolved on the stream's 'end' without waiting for the chunk still inside
// `onChunk`. Node can emit 'end' right after the last chunk when that chunk and EOF were buffered
// together, even while the consumer has paused the stream, so a caller (the AV scan) could finish
// before its last chunk was handled. The read now resolves only after the last onChunk settled.

const storage = await import('../src/utils/storage.js');

/** A source that hands over its chunks and then EOF in the same tick, whatever pause() says. */
class EndsWithLastChunk extends EventEmitter {
  constructor(private readonly chunks: Buffer[]) {
    super();
    setImmediate(() => {
      for (const c of this.chunks) this.emit('data', c);
      this.emit('end');
    });
  }
  pause() {
    return this;
  }
  resume() {
    return this;
  }
  destroy() {
    /* nothing held */
  }
}

function serve(chunks: Buffer[]): void {
  const driver: StorageDriver = {
    ...createInMemoryStorageDriver(),
    getStream: async () => ({
      stream: new EndsWithLastChunk(chunks) as unknown as NodeJS.ReadableStream,
      contentType: 'application/octet-stream',
      size: chunks.reduce((n, c) => n + c.length, 0),
    }),
  };
  storage.__setWorkerStorageDriverForTests(driver);
}

afterEach(() => storage.__setWorkerStorageDriverForTests(undefined));

describe('streamObject waits for the last chunk when EOF arrives with it (#510)', () => {
  it('resolves only after the in-flight onChunk settled', async () => {
    serve([Buffer.from('the last chunk')]);
    const order: string[] = [];
    const result = await storage.streamObject('k', async (chunk) => {
      order.push(`start:${chunk.length}`);
      await new Promise((r) => setTimeout(r, 30));
      order.push('settled');
    });
    order.push('resolved');
    expect(order).toEqual(['start:14', 'settled', 'resolved']);
    expect(result).toEqual({ outcome: 'read', bytes: 14, stopped: false });
  });

  it('a callback that stops on the last chunk still reports stopped', async () => {
    serve([Buffer.from('abc')]);
    const result = await storage.streamObject('k', async () => {
      await new Promise((r) => setTimeout(r, 10));
      return false;
    });
    expect(result).toEqual({ outcome: 'read', bytes: 3, stopped: true });
  });

  it('a callback that throws on the last chunk rejects, after EOF has already arrived', async () => {
    serve([Buffer.from('abc')]);
    await expect(
      storage.streamObject('k', async () => {
        await new Promise((r) => setTimeout(r, 10));
        throw new Error('consumer failed');
      }),
    ).rejects.toThrow('consumer failed');
  });
});
