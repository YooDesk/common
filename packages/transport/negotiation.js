import { postSession } from './session.js';
import { ConnectivityError } from './rtc.js';

export class NegotiationInterrupted extends Error {}

// 调用者保留原session/path/requestID，响应丢失后仅精确重试，不重放业务。
export async function negotiateSession(options) {
  const { path, carrierLanes = false, carrierSwitch = false } = options;
  if (
    typeof carrierSwitch !== 'boolean' ||
    (carrierSwitch && (!carrierLanes || path !== 'resume')) ||
    typeof carrierLanes !== 'boolean' ||
    (carrierLanes && !carrierSwitch && !['stun', 'turn'].includes(path))
  )
    throw new TypeError('carrier lanes require an explicit RTC negotiation');
  return postSession('negotiate', options, {
    path,
    feature: carrierLanes && (carrierSwitch ? 'carrier-lanes.switch.v1' : 'carrier-lanes.v1'),
    // 授权/候选错误不是ConnectivityError，选择器不得据此继续试其他权限范围。
    async reject(response) {
      if (response.status === 503) {
        const failure = await response.json().catch(() => null);
        if (failure?.v === 2 && failure.error?.code === 'remote_negotiation_interrupted')
          throw new NegotiationInterrupted('session negotiation interrupted');
        if (
          path !== 'websocket' &&
          failure?.v === 2 &&
          (failure.error?.code === 'remote_path_unavailable' ||
            (carrierSwitch && failure.error?.code === 'carrier_lanes_unavailable'))
        )
          throw new ConnectivityError('negotiated path unavailable');
      }
      throw new Error(`session negotiation rejected (${response.status})`);
    },
  });
}
