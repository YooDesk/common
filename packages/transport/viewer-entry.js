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
export function rememberViewerDevice(productID, deviceID, context = window) {
  const prefix = `/${productID}/webclient/`;
  if (context.parent !== context || typeof deviceID !== 'string' || !deviceID ||
      !context.location.pathname.startsWith(prefix) ||
      !['desk/', 'vnc/', 'ssh/', 'rdp/'].includes(context.location.pathname.slice(prefix.length))) return;
  const entry = new URL(context.location.href);
  entry.searchParams.set('device_id', deviceID);
  context.history.replaceState(context.history.state, '', entry.pathname + entry.search + entry.hash);
}
