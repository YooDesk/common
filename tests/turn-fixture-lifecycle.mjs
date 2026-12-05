import { productID } from './product-id.mjs';
export function turnRendererJob(job) {
  return {
    initial: job.initial,
    csrf: job.csrf,
    backend: job.backend,
    download_sha256: job.download_sha256,
    turn_ip: job.turn_ip,
    business_first: job.business_first,
  };
}

// This function is serialized as one credential-free init script. Resource
// values remain in the renderer where the SDK originally created them.
export function installTurnCleanup() {
  globalThis.__cleanupTurnFixture = async ({
    sdk,
    session,
    csrf,
    signal,
    control,
    link,
    socket,
    stopMaintenance,
    maintenance,
  }) => {
    const status = { failed: [], releaseAttempted: false, releaseRequestSucceeded: false };
    try {
      stopMaintenance?.abort();
    } catch {
      status.failed.push('maintenance-stop');
    }
    if (maintenance) await maintenance.catch(() => {});
    for (const [name, resource] of [
      ['socket', socket],
      ['link', link],
      ['control', control],
      ['signal', signal],
    ]) {
      try {
        await resource?.close();
      } catch {
        status.failed.push(name);
      }
    }
    if (session) {
      status.releaseAttempted = true;
      try {
        await sdk.releaseSession({
          origin: location.origin,
          productID,
          session,
          csrfToken: csrf,
          requestID: crypto.randomUUID(),
        });
        status.releaseRequestSucceeded = true;
      } catch {
        status.failed.push('release');
      }
    }
    return status;
  };
}
