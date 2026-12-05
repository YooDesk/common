// Never retain renderer error text, URLs, grants or arbitrary signal fields.
export function remoteDiagnostics() {
  const socketHandshakes = [], resumeSteps = [];
  const sockets = new Map();
  const faultMessages = Object.create(null);
  let socketErrors = 0, pageErrors = 0, untrackedSockets = 0;
  const increment = (value) => Math.min(Number.MAX_SAFE_INTEGER, value + 1);
  return {
    console(type, value) {
      if (type === 'error') socketErrors = increment(socketErrors);
      if (typeof value !== 'string' || value.length > 96 || resumeSteps.length >= 64) return;
      if (/^resume-step:(negotiate|initial-relay|initial-bound|download|first-business-echo|candidate-preparation-failure|active-turn-credential-refresh|probe-failed|(?:switch|interrupt)-(?:stun|turn|mixed|websocket))$/.test(value))
        resumeSteps.push(value.slice(12));
    },
    pageError() { pageErrors = increment(pageErrors); },
    created(requestId, url) {
      let path;
      try { path = new URL(url).pathname; } catch { return; }
      const kind = path.endsWith('/signal/') ? 'signal' : path.endsWith('/relay/') ? 'relay' : undefined;
      if (!kind) return;
      if (sockets.size >= 64) { untrackedSockets = increment(untrackedSockets); return; }
      sockets.set(requestId, kind);
    },
    handshake(requestId, status) {
      const kind = sockets.get(requestId);
      if (kind && socketHandshakes.length < 64 && Number.isInteger(status) && status >= 100 && status <= 599)
        socketHandshakes.push({ kind, status });
    },
    closed(requestId) { sockets.delete(requestId); },
    fault(value) {
      const type = ['offer', 'answer', 'ice_candidate'].includes(value?.type) ? value.type : 'other';
      const generation = ['1', '2'].includes(value?.payload?.negotiation_generation) ? value.payload.negotiation_generation : 'other';
      const key = `${type}/${generation}`;
      faultMessages[key] = increment(faultMessages[key] ?? 0);
    },
    snapshot() {
      return { socketHandshakes: socketHandshakes.slice(), socketErrors, pageErrors,
        resumeSteps: resumeSteps.slice(), faultMessages: { ...faultMessages },
        trackedSockets: sockets.size, untrackedSockets };
    },
  };
}
