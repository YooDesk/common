export function liveOrigin(value, option) {
  if (!value) throw new Error(`Set ${option} explicitly for live acceptance`);
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error(`${option} must be an HTTPS origin without credentials, path, query, or fragment`);
  }
  return url.origin;
}
