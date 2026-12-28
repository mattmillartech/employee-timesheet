import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { tabQueueKey, TabWriteQueue } from '@/lib/tabWriteQueue';

describe('TabWriteQueue', () => {
  it('serializes concurrent mutations on the same (sheetId, tabName) in FIFO order', async () => {
    const queue = new TabWriteQueue();
    const events: string[] = [];
    const key = tabQueueKey('sheet-1', 'alice');

    const p1 = queue.enqueue(key, async () => {
      events.push('start-1');
      await new Promise((r) => setTimeout(r, 30));
      events.push('end-1');
      return 1;
    });
    const p2 = queue.enqueue(key, async () => {
      events.push('start-2');
      await new Promise((r) => setTimeout(r, 10));
      events.push('end-2');
      return 2;
    });
    const p3 = queue.enqueue(key, async () => {
      events.push('start-3');
      events.push('end-3');
      return 3;
    });

    const results = await Promise.all([p1, p2, p3]);
    assert.deepEqual(results, [1, 2, 3]);
    assert.deepEqual(events, ['start-1', 'end-1', 'start-2', 'end-2', 'start-3', 'end-3']);
    assert.equal(queue.size(), 0);
  });

  it('allows different tabs to run concurrently', async () => {
    const queue = new TabWriteQueue();
    const events: string[] = [];

    const pAlice = queue.enqueue(tabQueueKey('sheet-1', 'alice'), async () => {
      events.push('alice-start');
      await new Promise((r) => setTimeout(r, 25));
      events.push('alice-end');
    });
    const pBob = queue.enqueue(tabQueueKey('sheet-1', 'bob'), async () => {
      events.push('bob-start');
      events.push('bob-end');
    });

    await Promise.all([pAlice, pBob]);
    assert.equal(events[0], 'alice-start');
    assert.equal(events[1], 'bob-start');
    assert.equal(events[2], 'bob-end');
    assert.equal(events[3], 'alice-end');
  });

  it('continues processing subsequent tasks after a failure', async () => {
    const queue = new TabWriteQueue();
    const key = tabQueueKey('sheet-1', 'alice');

    const failing = queue.enqueue(key, async () => {
      throw new Error('boom');
    });
    const next = queue.enqueue(key, async () => 'recovered');

    await assert.rejects(() => failing, /boom/);
    assert.equal(await next, 'recovered');
    assert.equal(queue.size(), 0);
  });
});
