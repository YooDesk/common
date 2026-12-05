// 登录表单先于异步 SDK import 就绪；两阶段共用原来的 45 秒截止。
export async function waitForViewerTransport(view) {
  const deadline = Date.now() + 45000;
  await view.waitForFunction(() => window[`${document.documentElement.dataset.productId}-transport-ready`] !== undefined, undefined, {
    timeout: Math.min(25000, deadline - Date.now()),
  });
  return view.evaluate(
    async (remaining) => {
      let timer;
      try {
        const transport = await Promise.race([
          window[`${document.documentElement.dataset.productId}-transport-ready`],
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('SDK_deadline')), remaining);
          }),
        ]);
        return transport.state;
      } finally {
        clearTimeout(timer);
      }
    },
    Math.max(0, deadline - Date.now()),
  );
}
