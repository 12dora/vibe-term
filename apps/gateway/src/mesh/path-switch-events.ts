import type { LinkSession } from '@vibeterm/shared/link';
import type { PeerTransportKind } from './types';

/** 选路把对端的 live 从 from 换到 to：入口转发据此把可续传的长流迁过去（A15）。 */
export type PathSwitchEvent = {
  nodeId: string;
  from: LinkSession;
  to: LinkSession;
  fromTransport: PeerTransportKind;
  toTransport: PeerTransportKind;
  /** 旧 live 正在退役 / 失健康：迁移不受每流冷却限制。 */
  urgent?: boolean;
};

export type PathSwitchListener = (event: PathSwitchEvent) => void;

export class PathSwitchEvents {
  private readonly listeners = new Set<PathSwitchListener>();

  subscribe(listener: PathSwitchListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: PathSwitchEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // a listener must not break path selection
      }
    }
  }

  clear(): void {
    this.listeners.clear();
  }
}
