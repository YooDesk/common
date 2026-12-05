// Intercept the real Chromium response, keeping normal browser TLS/cookie rules.
// No API replay: the first ACK reaches the authority exactly once.
export async function interceptCommittedAccountAck(context, page, origin, productId) {
  const session = await context.newCDPSession(page);
  let resolveCommit, rejectCommit;
  const committed = new Promise((resolve, reject) => {
    resolveCommit = resolve;
    rejectCommit = reject;
  });
  committed.catch(() => {});
  let first = true;
  let cookies;
  const name = new RegExp(`^__Host-${productId}_account_`);
  const paused = async (event) => {
    try {
      if (event.responseStatusCode === undefined && event.responseErrorReason === undefined) {
        if (!first) {
          await session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'Aborted' });
          return;
        }
        first = false;
        cookies = (await context.cookies(origin)).filter((cookie) => name.test(cookie.name));
        await session.send('Fetch.continueRequest', { requestId: event.requestId, interceptResponse: true });
        return;
      }
      if (event.responseStatusCode !== 200 || !cookies?.length)
        throw new Error('ACK authority response not committed');
      // Restore pre-response cookies if network response processing applied any.
      await context.clearCookies({ name, domain: new URL(origin).hostname });
      await context.addCookies(cookies);
      await session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'Aborted' });
      resolveCommit();
    } catch {
      await session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'Aborted' }).catch(() => {});
      rejectCommit(new Error('committed ACK interception failed'));
    }
  };
  session.on('Fetch.requestPaused', paused);
  await session.send('Fetch.enable', { patterns: [{
    urlPattern: `${origin}/${productId}/api/v2/browser/refresh/ack/`,
    requestStage: 'Request',
  }] });
  return {
    committed,
    async dispose() {
      session.off('Fetch.requestPaused', paused);
      await session.send('Fetch.disable').catch(() => {});
      await session.detach().catch(() => {});
    },
  };
}

export function observeAccountResponses(page, responses) {
  page.on('response', (response) => {
    responses.push({ path: new URL(response.url()).pathname, status: response.status() });
    if (responses.length > 64) responses.splice(0, responses.length - 64);
  });
}
