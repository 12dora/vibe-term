// 内置 HTTPS / TLS 的模式与 DNS-01 服务商集合，保持前后端、网关运行时与 CLI 校验一致。
// 模块必须保持浏览器安全（不引 `node:*`、不读 `process.env`）：前端 bundle 会带上 `@vibeterm/shared/net`。

export const TLS_MODES = ['none', 'external', 'selfsigned', 'acme'] as const;
export type TlsMode = (typeof TLS_MODES)[number];

export const TLS_BUILTIN_LISTENER_MODES = ['selfsigned', 'acme'] as const;
export type TlsBuiltinListenerMode = (typeof TLS_BUILTIN_LISTENER_MODES)[number];

export const TLS_NO_LISTENER_MODES = ['none', 'external'] as const;
export type TlsNoListenerMode = (typeof TLS_NO_LISTENER_MODES)[number];

export const TLS_DNS_PROVIDERS = ['cloudflare', 'dnspod'] as const;
export type TlsDnsProviderId = (typeof TLS_DNS_PROVIDERS)[number];

export function isTlsMode(value: unknown): value is TlsMode {
  return typeof value === 'string' && (TLS_MODES as readonly string[]).includes(value);
}

export function isBuiltinListenerTlsMode(value: unknown): value is TlsBuiltinListenerMode {
  return (
    typeof value === 'string' && (TLS_BUILTIN_LISTENER_MODES as readonly string[]).includes(value)
  );
}

export function isNoListenerTlsMode(value: unknown): value is TlsNoListenerMode {
  return typeof value === 'string' && (TLS_NO_LISTENER_MODES as readonly string[]).includes(value);
}

export function isTlsDnsProviderId(value: unknown): value is TlsDnsProviderId {
  return typeof value === 'string' && (TLS_DNS_PROVIDERS as readonly string[]).includes(value);
}
