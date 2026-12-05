// Serialized into the isolated test renderer; no host job/credential captured.
export function installFileLoadLifecycle() {
  globalThis.__fileLoadTools = {
    scope(records) {
      const controller = new AbortController();
      const pending = new Set();
      let cancellation;
      const cancel = (reason) => {
        if (cancellation) return cancellation;
        cancellation = Promise.resolve().then(async () => {
          if (reason !== undefined) controller.abort(reason);
          const failed = [];
          for (const record of records) {
            try {
              record.stop?.abort();
            } catch {
              failed.push('maintenance-stop');
            }
          }
          await Promise.allSettled(records.map((record) => record.maintenance));
          if (!controller.signal.aborted) controller.abort(new Error('file workload stopped'));
          await Promise.all(
            records.map(async (record) => {
              for (const [name, resource] of [
                ['link', record.link],
                ['control', record.control],
                ['signal', record.signal],
              ]) {
                try {
                  await resource?.close();
                } catch {
                  failed.push(name);
                }
              }
            }),
          );
          return failed;
        });
        return cancellation;
      };
      const track = (promise) => {
        const task = Promise.resolve(promise);
        pending.add(task);
        task.then(
          () => pending.delete(task),
          (error) => {
            pending.delete(task);
            void cancel(error ?? new Error('file workload failed'));
          },
        );
        return task;
      };
      const drain = async () => {
        if (cancellation) await cancellation;
        while (pending.size) await Promise.allSettled([...pending]);
      };
      return {
        signal: controller.signal,
        cancel,
        track,
        drain,
        async deadline(promise, milliseconds, label) {
          // Aggregates can await nested deadlines. Track actual transfers only,
          // otherwise joining an aggregate from its child would wait on itself.
          const task = Promise.resolve(promise);
          const timer = setTimeout(() => {
            void cancel(new Error(label));
          }, milliseconds);
          try {
            const result = await task;
            controller.signal.throwIfAborted();
            return result;
          } catch (error) {
            const failure = error ?? new Error('file operation failed');
            await cancel(failure);
            await drain();
            throw failure;
          } finally {
            clearTimeout(timer);
          }
        },
      };
    },
    async text(response, limit = 256) {
      if (!response.body) return '';
      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let bytes = 0,
        value = '',
        done = false;
      try {
        while (true) {
          const item = await reader.read();
          if (item.done) {
            done = true;
            return value + decoder.decode();
          }
          bytes += item.value.byteLength;
          if (bytes > limit) throw new Error('file acknowledgement size limit');
          value += decoder.decode(item.value, { stream: true });
        }
      } finally {
        if (!done) await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    },
  };
}
