import type { LinkSession } from '@vibeterm/shared/link';

const linkOfStream = new WeakMap<object, LinkSession>();

/** 记下转发 ws 流开在哪条对端 session 上：选路切换时只迁移旧 live 上的流（A15）。 */
export function noteWsStreamLink<T extends object>(stream: T, link: LinkSession): T {
  linkOfStream.set(stream, link);
  return stream;
}

export function wsStreamLinkOf(stream: object): LinkSession | undefined {
  return linkOfStream.get(stream);
}
