export function deskPolicy(session, watermark) {
  if (session.capability !== 'webservice' || session.target_id === 'local') return null;
  if (!['intranet-desk', 'intranet-desk-capture', 'intranet-desk-confirm-files', 'intranet-desk-capture-confirm-files'].includes(session.target_id))
    throw new Error('Unknown desktop authorization');
  if (!Number.isInteger(watermark?.mask) || watermark.mask < 0 || watermark.mask > 127 ||
      !Number.isInteger(watermark.opacity) || watermark.opacity < 0 || watermark.opacity > 100)
    throw new Error('Invalid desktop watermark');
  const fields = ['actor', 'viewer_ip', 'viewer_mac', 'device', 'device_ip', 'device_mac'];
  for (const [index, key] of fields.entries()) {
    if (watermark[key] !== undefined && (!(watermark.mask & (1 << index)) || typeof watermark[key] !== 'string'))
      throw new Error('Unexpected desktop watermark field');
  }
  const capture = ['intranet-desk-capture', 'intranet-desk-capture-confirm-files'].includes(session.target_id);
  return Object.freeze({ capture, watermark: Object.freeze(watermark) });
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
