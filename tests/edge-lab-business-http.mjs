// SDK 内的合成 Response 不经过 Playwright 的网络事件；只记录固定端点及数字，不保存正文。
export async function installBusinessHTTPTrace(view) {
  await view.evaluate(() => {
    const trace = { clicks: 0, submits: 0, requests: [] };
    window.__labBusinessHTTPTrace = trace;
    document.addEventListener(
      'click',
      (event) => {
        if (event.target.closest?.('#challenge-submit')) trace.clicks++;
      },
      true,
    );
    document.querySelector('#challenge-form')?.addEventListener(
      'submit',
      () => {
        trace.submits++;
      },
      true,
    );
    const originalFetch = window.fetch;
    window.fetch = async function (input, init) {
      const path = String(input?.url ?? input).split('?')[0];
      const endpoint = /\/challenges\/[^/]+\/responses\/$/.test(path)
        ? 'challenge_response'
        : /\/challenges\/$/.test(path)
          ? 'challenge_snapshot'
          : /\/credentials\/$/.test(path)
            ? 'credential_create'
            : /\/(?:connector-)?access\/v2\/session\/$/.test(path)
              ? 'access_snapshot'
              : /\/stream-tickets\/$/.test(path)
                ? 'stream_ticket'
                : /\/api\/v2\/sessions\/[^/]+\/$/.test(path)
                  ? 'session_snapshot'
                  : /\/api\/v2\/sessions\/$/.test(path)
                    ? 'sessions'
                    : /\/api\/v2\//.test(path)
                      ? 'other_business_api'
                      : undefined;
      if (!endpoint || trace.requests.length >= 128) return originalFetch.call(this, input, init);
      const row = {
        endpoint,
        method: init?.method ?? input?.method ?? 'GET',
        at: Date.now(),
        state: 'pending',
      };
      trace.requests.push(row);
      try {
        const response = await originalFetch.call(this, input, init);
        row.status = response.status;
        row.content_length = response.headers.get('content-length');
        row.state = 'completed';
        response.json = async () => {
          try {
            const text = await response.text();
            row.json_bytes = new TextEncoder().encode(text).length;
            return JSON.parse(text);
          } catch (error) {
            row.json_error = error.name;
            throw error;
          }
        };
        return response;
      } catch (error) {
        row.state = 'failed';
        row.error = /^[A-Za-z]{1,64}$/.test(error.name) ? error.name : 'request_error';
        throw error;
      } finally {
        row.duration_ms = Date.now() - row.at;
      }
    };
  });
}
