// 测试辅助：每个用例独立的服务实例与固定时钟。
import { once } from 'node:events';

import { createOfficeServer } from '../office/serve.mjs';

export const T0 = '2026-12-03T09:00:00Z';
export const CUTOFF = '2026-12-06T12:00:00Z';

export async function startServer(initialNow = T0) {
  let now = initialNow;
  const instance = await createOfficeServer({ now: () => now });
  instance.server.listen(0, '127.0.0.1');
  await once(instance.server, 'listening');
  const base = `http://127.0.0.1:${instance.server.address().port}`;

  const request = async (method, path, body) => {
    const response = await fetch(base + path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await response.json();
    return { status: response.status, json };
  };

  return {
    base,
    setNow: (value) => {
      now = value;
    },
    get: (path, at) => request('GET', at ? `${path}?at=${encodeURIComponent(at)}` : path),
    post: (path, body, at) => request('POST', at ? `${path}?at=${encodeURIComponent(at)}` : path, body),
    store: instance.store,
    async close() {
      instance.server.close();
      instance.server.closeAllConnections();
      await once(instance.server, 'close');
    },
  };
}
