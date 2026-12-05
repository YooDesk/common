import { spawn } from 'node:child_process';

function waitForExit(exited, milliseconds) {
  let timer;
  return Promise.race([
    exited,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('fixture shutdown timed out')), milliseconds); }),
  ]).finally(() => clearTimeout(timer));
}

export function launchFixture(executable, { args = [], signal, budgetMs = 5000 } = {}) {
  const stop = new AbortController();
  const lifetime = AbortSignal.any([stop.signal, AbortSignal.timeout(budgetMs), ...(signal ? [signal] : [])]);
  const child = spawn(executable, args, { stdio: ['ignore', 'pipe', 'inherit'] });
  let finishing = false;
  const exited = new Promise((resolve) => child.once('close', (code, signal) => resolve([code, signal])));
  child.once('error', () => stop.abort(new Error('fixture could not start')));
  child.once('exit', () => {
    if (!finishing) stop.abort(new Error('fixture exited before protocol completion'));
  });
  return {
    child, exited, signal: lifetime,
    async finish(completed) {
      finishing = true;
      const running = () => child.exitCode === null && child.signalCode === null && child.pid;
      if (!completed && running()) child.kill();
      let result;
      try { result = await waitForExit(exited, 2000); }
      catch {
        if (running()) child.kill('SIGKILL');
        result = await waitForExit(exited, 2000);
        if (completed) throw new Error('successful fixture required forced termination');
      } finally { child.stdout?.destroy(); }
      if (completed && (result[0] !== 0 || result[1] !== null)) throw new Error('fixture did not exit successfully');
      return result;
    },
  };
}
