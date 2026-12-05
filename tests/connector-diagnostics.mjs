export function connectorDiagnostics() {
  let pageErrors = 0, localErrors = 0, requestFailures = 0;
  const responses = [];
  const increment = (value) => Math.min(Number.MAX_SAFE_INTEGER, value + 1);
  return {
    observeContext(context, localOrigin) {
      const local = localOrigin ? new URL(localOrigin).origin : undefined;
      context.on('page', (page) => {
        page.on('pageerror', () => { pageErrors = increment(pageErrors); });
        page.on('requestfailed', () => { requestFailures = increment(requestFailures); });
        page.on('response', (response) => {
          const status = response.status();
          if (local && status >= 400 && new URL(response.url()).origin === local)
            localErrors = increment(localErrors);
          if (responses.length < 64 && Number.isInteger(status) && status >= 100 && status <= 599) {
            const rawMethod = response.request().method();
            const method = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(rawMethod) ? rawMethod : 'OTHER';
            responses.push({ method, status });
          }
        });
      });
    },
    snapshot() { return { pageErrors, localErrors, requestFailures, responses: responses.map((item) => ({ ...item })) }; },
  };
}
