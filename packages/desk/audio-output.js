// 共用远端音频输出：扬声器静音不影响录制，录制轨道在重连期间保持不变。
window[`${document.documentElement.dataset.productId}-audio-output`] = function ({
  button,
  report,
  onNeeded = () => {},
}) {
  let context,
    input,
    speaker,
    capture,
    enabled = false,
    recordings = 0,
    nextTime = 0;
  const sources = new Set();
  const ensure = () => {
    if (!context) {
      context = new AudioContext({ sampleRate: 48000 });
      input = context.createGain();
      speaker = context.createGain();
      speaker.gain.value = enabled ? 1 : 0;
      capture = context.createMediaStreamDestination();
      input.connect(speaker).connect(context.destination);
      input.connect(capture);
    }
    return context;
  };
  const paint = () => {
    button.textContent = enabled ? "关闭声音" : "开启声音";
    button.title = enabled ? "关闭扬声器（不影响录屏声音）" : "开启远端声音";
    button.setAttribute("aria-pressed", String(enabled));
  };
  const reset = () => {
    for (const source of sources) source.stop();
    sources.clear();
    nextTime = 0;
  };
  const api = {
    get active() {
      return enabled || recordings > 0;
    },
    get context() {
      return context;
    },
    reset,
    play(buffer) {
      if (!api.active || !context || context.state !== "running") return;
      if (nextTime > context.currentTime + 0.25) return;
      nextTime = Math.max(nextTime, context.currentTime + 0.015);
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(input);
      sources.add(source);
      source.onended = () => sources.delete(source);
      source.start(nextTime);
      nextTime += buffer.duration;
    },
    pcm(bytes, channels, rate) {
      if (!api.active || !context) return;
      if (
        ![1, 2].includes(channels) ||
        ![22050, 44100, 48000].includes(rate) ||
        !(bytes instanceof Uint8Array) ||
        bytes.length > 2 * 1024 * 1024 ||
        bytes.length % (channels * 2)
      )
        throw new Error("无效的RDP PCM音频数据");
      if (!bytes.length) return;
      const frames = bytes.length / channels / 2;
      const buffer = context.createBuffer(channels, frames, rate);
      const view = new DataView(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      );
      for (let channel = 0; channel < channels; channel++) {
        const samples = buffer.getChannelData(channel);
        for (let frame = 0; frame < frames; frame++)
          samples[frame] =
            view.getInt16((frame * channels + channel) * 2, true) / 32768;
      }
      api.play(buffer);
    },
  };
  button.onclick = async () => {
    try {
      enabled = !enabled;
      if (enabled) {
        ensure();
        await context.resume();
      }
      if (speaker) speaker.gain.value = enabled ? 1 : 0;
      onNeeded();
      paint();
    } catch (error) {
      enabled = false;
      paint();
      report(error.message);
    }
  };
  document.addEventListener(`${document.documentElement.dataset.productId}-audio-capability`, (event) => {
    event.detail.available = !button.hidden && !button.disabled;
  });
  document.addEventListener(`${document.documentElement.dataset.productId}-recording-audio`, (event) => {
    if (button.hidden || button.disabled) return;
    ensure();
    recordings++;
    let released = false;
    event.detail.audio = {
      stream: capture.stream,
      ready: context.resume(),
      release() {
        if (released) return;
        released = true;
        recordings--;
        onNeeded();
      },
    };
    onNeeded();
  });
  paint();
  return api;
};
