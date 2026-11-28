import type { DeliveryAdapter } from '@notify-hub/contracts';

export const streamAdapter: DeliveryAdapter = {
  kind: 'stream',
  validateConfig(config) {
    return config && typeof config === 'object' && !Array.isArray(config) && Object.keys(config).length === 0
      ? { ok: true } : { ok: false, error: 'stream 不需要投递配置' };
  },
  async deliver(batch, _config, { dispatchStream }) {
    return dispatchStream ? dispatchStream(batch) : { ok: false, retryable: true, error: '接收端已离线' };
  },
};
