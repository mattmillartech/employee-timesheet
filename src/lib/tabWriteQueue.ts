/**
 * Per-(sheetId, tabName) async write queue.
 *
 * Ensures all client-side slot mutations (appends, updates, deletes) for a
 * given spreadsheet tab execute strictly in FIFO order, preventing concurrent
 * edits and row-shifting deletes from racing on Google Sheets row indexes.
 *
 * Mutations for different tabs or sheets still run independently in parallel.
 * A rejected task never blocks subsequent queued tasks.
 */
export class TabWriteQueue {
  private readonly tails = new Map<string, Promise<unknown>>();

  public enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const entry: { tail?: Promise<void> } = {};
    const next = previous
      .catch(() => undefined)
      .then(() => task())
      .finally(() => {
        if (this.tails.get(key) === entry.tail) {
          this.tails.delete(key);
        }
      });

    entry.tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, entry.tail);

    return next;
  }

  public size(): number {
    return this.tails.size;
  }
}

export function tabQueueKey(sheetId: string, tabName: string): string {
  return `${sheetId}::${tabName}`;
}
