type Consumer = { close(): Promise<void> };

// Both shutdown paths can run in the same process. Register only consumers
// actually started by the API. Standalone workers must never start imports.
export function createDrain() {
  const consumers = new Set<Consumer>();
  let pending: Promise<void> | undefined;
  return {
    register(...workers: Consumer[]) {
      for (const worker of workers) consumers.add(worker);
    },
    stop() {
      // BullMQ close() stops intake and waits for the current job's lock.
      return pending ??= Promise.allSettled(
        Array.from(consumers, worker => Promise.resolve().then(() => worker.close()))
      ).then(results => {
        if (results.some(result => result.status === 'rejected')) {
          console.warn('[API] An inline worker failed to close cleanly');
        }
      });
    },
  };
}

export const inlineDrain = createDrain();

export function archiveConsumer(loop: { stop(): void; busy(): boolean }): Consumer {
  return {
    async close() {
      loop.stop();
      while (loop.busy()) await new Promise(resolve => setTimeout(resolve, 100));
    },
  };
}
