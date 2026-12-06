import { describe, expect, test } from 'bun:test';
import { PEER, addTestPath, pathTestState } from './path-test-fixtures';
import { type PathLossHost, losePath } from './peer-path-loss';
import { detachOpenPath } from './peer-paths';

function host(gone: string[]): PathLossHost {
  const state = pathTestState({ now: 100_000 });
  return {
    state,
    deps: {} as PathLossHost['deps'],
    unstableDc: {} as PathLossHost['unstableDc'],
    pathsChanged: () => undefined,
    onPeerGone: (peerId) => gone.push(peerId),
  };
}

describe('losePath', () => {
  test('the last path closing after its retire finished still clears peer-level timers', () => {
    const gone: string[] = [];
    const h = host(gone);
    const path = addTestPath(h.state, { transport: 'relay', at: 100_000 });
    detachOpenPath(h.state, path);
    path.finishRetired = true;
    losePath(h, path, 'retired');
    expect(gone).toEqual([PEER]);
  });

  test('a finished retire next to another open path leaves the peer alone', () => {
    const gone: string[] = [];
    const h = host(gone);
    addTestPath(h.state, { transport: 'ws-secure', at: 100_000 });
    const path = addTestPath(h.state, { transport: 'relay', at: 100_000 });
    detachOpenPath(h.state, path);
    path.finishRetired = true;
    losePath(h, path, 'retired');
    expect(gone).toEqual([]);
  });
});
