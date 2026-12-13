export function waitOrAbort(delay, signal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, delay);
    signal.addEventListener('abort', finish, { once: true });
  });
}

export function jitterDelay(delay) {
  return Math.max(1, Math.floor(delay * (0.8 + Math.random() * 0.2)));
}

export class DrainPoller {
  #timer;
  #delay = 4;

  constructor(poll) {
    this.poll = poll;
  }

  wait() {
    if (this.#timer !== undefined) return;
    const delay = jitterDelay(this.#delay);
    this.#delay = Math.min(32, this.#delay * 2);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.poll();
    }, delay);
  }

  reset() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#delay = 4;
  }
}
