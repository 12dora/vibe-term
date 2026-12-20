import { isWildcardIpHost } from '@vibeterm/shared';
export { isWildcardIpHost };
export function isIpv4Family(family: string | number | undefined): boolean {
  return family === 'IPv4' || family === 4;
}

export function isIpv6Family(family: string | number | undefined): boolean {
  return family === 'IPv6' || family === 6;
}

export function isWildcardBindHost(host: string): boolean {
  return isWildcardIpHost(host) || host === '*';
}

export function ipv6PrefixEqual(a: number[], b: number[], prefixLen: number): boolean {
  if (prefixLen <= 0) return true;
  const bits = Math.min(prefixLen, 128);
  const full = Math.floor(bits / 16);
  for (let i = 0; i < full; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return false;
  }
  const rem = bits % 16;
  if (rem === 0) return true;
  const mask = (0xffff << (16 - rem)) & 0xffff;
  return ((a[full] ?? 0) & mask) === ((b[full] ?? 0) & mask);
}

export function parseIpv6Side(side: string | undefined): string[] | null {
  if (side === undefined || side.length === 0) return [];
  const parts = side.split(':');
  if (parts.some((part) => part.length === 0 || part.length > 4 || !/^[0-9a-f]+$/.test(part))) {
    return null;
  }
  return parts;
}

export function parseIpv4Octets(address: string): number[] | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    octets.push(n);
  }
  return octets;
}
