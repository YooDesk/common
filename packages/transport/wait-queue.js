export function watchDeadline(signal, timeoutMs, timeoutMessage, abortMessage, fail) {
  const abort = () => fail(abortMessage ? signal.reason ?? new Error(abortMessage) : signal.reason);
  const timer = timeoutMs === undefined ? undefined : setTimeout(() => fail(new Error(timeoutMessage)), timeoutMs);
  signal?.addEventListener('abort', abort, { once: true });
  return () => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  };
}

export class WaitQueue extends Set {
  wait(signal, { timeoutMs, timeoutMessage, abortMessage, snapshot } = {}) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const fail = error => {
        if (!this.delete(waiter)) return;
        stop();
        reject(error);
      };
      const update = value => {
        if (snapshot) {
          try { value = snapshot(); } catch (error) { fail(error); return; }
          if (value === undefined) return;
        }
        if (!this.delete(waiter)) return;
        stop();
        resolve(value);
      };
      const waiter = { update, fail };
      const stop = watchDeadline(signal, timeoutMs, timeoutMessage, abortMessage, fail);
      this.add(waiter);
      if (snapshot) update();
    });
  }

  notify(value) {
    for (const waiter of [...this]) waiter.update(value);
  }

  reject(error) {
    for (const waiter of [...this]) waiter.fail(error);
  }
}
