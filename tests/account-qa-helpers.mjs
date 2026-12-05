// Screenshot masking changes pixels only; the actual submitted form is intact.
export function accountScreenshot(page, options) {
  return page.screenshot({
    ...options,
    mask: [page.locator('input[name="email"], input[name="code"], input[type="password"], input[name*="password" i]')],
    maskColor: '#000000',
  });
}

export async function accountFormAction(button) {
  return button.evaluate((element) => {
    if (!element.form) throw new Error('form required');
    const url = new URL(element.getAttribute('formaction') ?? element.form.getAttribute('action') ?? location.href, document.baseURI);
    url.hash = '';
    return { url: url.href, method: (element.getAttribute('formmethod') ?? element.form.method).toUpperCase() };
  });
}

export function accountFormResponse(response, action) {
  return response.request().method() === action.method && response.url() === action.url;
}
