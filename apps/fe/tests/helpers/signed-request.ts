import { randomBytes } from 'node:crypto';
import type { Page } from '@playwright/test';
import {
  POP_VERSION,
  buildPopMessage,
  popTargetFromUrl,
} from '../../../../packages/shared/src/auth/index.ts';
import { POP_HEADER } from '../../../../packages/shared/src/http/mesh-headers.ts';

export interface SignedResponse {
  ok(): boolean;
  status(): number;
  text(): string;
  json(): unknown;
}

/**
 * 以页面当前登录的会话发一次带持有证明的请求；`path` 可带 `/n/<nodeId>` 前缀。
 *
 * 会话私钥不可导出，只能在页面里用：待签文本在这边按线协议拼好，页面从 `vibeterm-auth-pop`
 * 取出目标节点绑定的那把钥，签名后用浏览器自己的 cookie 发出。页面必须停在入口的同源地址上。
 */
export async function signedRequest(
  page: Page,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  data?: unknown
): Promise<SignedResponse> {
  const ts = Date.now();
  const nonce = randomBytes(12).toString('base64url');
  const res = await page.evaluate(
    async (input) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open('vibeterm-auth-pop', 1);
        // 应用还没建过库就中止这次打开，不留下一个缺表的空库。
        open.onupgradeneeded = () => open.transaction?.abort();
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(new Error('no stored session key: sign in first'));
      });
      const record = await new Promise<{
        keys: Record<string, { privateKey: CryptoKey }>;
        nodes: Record<string, { pk: string }>;
      } | null>((resolve, reject) => {
        const get = db.transaction('session', 'readonly').objectStore('session').get('current');
        get.onsuccess = () => resolve(get.result ?? null);
        get.onerror = () => reject(get.error);
      }).finally(() => db.close());
      const bound = record?.nodes[input.nodeId];
      if (!record || !bound) throw new Error(`no session key bound to node ${input.nodeId}`);
      const signature = await crypto.subtle.sign(
        'Ed25519',
        record.keys[bound.pk].privateKey,
        new TextEncoder().encode(input.message)
      );
      const sig = btoa(String.fromCharCode(...new Uint8Array(signature)))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
      const response = await fetch(input.path, {
        method: input.method,
        credentials: 'include',
        headers: {
          [input.header]: `${input.proofPrefix}.${sig}`,
          ...(input.body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: input.body,
      });
      return { status: response.status, text: await response.text() };
    },
    {
      method,
      path,
      nodeId: /^\/n\/([0-9a-f]{32})(?=\/)/.exec(path)?.[1] ?? 'self',
      message: new TextDecoder().decode(buildPopMessage(popTargetFromUrl(method, path), ts, nonce)),
      header: POP_HEADER,
      proofPrefix: `${POP_VERSION}.${ts}.${nonce}`,
      body: data === undefined ? undefined : JSON.stringify(data),
    }
  );
  return {
    ok: () => res.status >= 200 && res.status < 300,
    status: () => res.status,
    text: () => res.text,
    json: () => JSON.parse(res.text) as unknown,
  };
}
