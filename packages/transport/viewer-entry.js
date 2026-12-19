export function deskPolicy(session, watermark) {
  if (session.capability !== 'webservice' || session.target_id === 'local') return null;
  if (!['intranet-desk', 'intranet-desk-capture'].includes(session.target_id))
    throw new Error('Unknown desktop authorization');
  if (!['actor', 'device', 'device_ip', 'viewer_ip'].every(key => typeof watermark?.[key] === 'string'))
    throw new Error('Missing desktop watermark');
  return Object.freeze({ capture: session.target_id === 'intranet-desk-capture', watermark: Object.freeze(watermark) });
}

// Retain only the authorized device selector so a top-level reload can obtain
// fresh page authority instead of reusing a released page generation.
export function rememberViewerDevice(productID, deviceCode, context = window) {
  const prefix = `/${productID}/webclient/`;
  if (context.parent !== context || typeof deviceCode !== 'string' || !/^[1-9][0-9]{8}$/.test(deviceCode) ||
      !context.location.pathname.startsWith(prefix) ||
      !/^(?:[1-9][0-9]{8}\/)?(?:desk|vnc|ssh|rdp)\/$/.test(context.location.pathname.slice(prefix.length))) return;
  const protocol = context.location.pathname.split('/').at(-2);
  const path = `${prefix}${deviceCode}/${protocol}/`;
  if (context.location.pathname !== path || context.location.search || context.location.hash)
    context.history.replaceState(context.history.state, '', path);
}
