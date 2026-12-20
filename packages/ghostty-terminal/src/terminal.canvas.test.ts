import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test';
import {
  type FakeBindings,
  type FakeDom,
  type FakeElement,
  type FakeEvent,
  type FakeWindowTarget,
  TEST_THEME,
  createFakeBindings,
  findCanvasByLayer,
  findElementByClass,
  findElementsByTag,
  installFakeDom,
  mockGhosttyWasm,
  restoreRealTerminalModules,
} from './test-support/fake-dom';
import { lineModelFromText } from './test-support/selection-line-model';

// 鼠标 / 滚轮事件是本文件独有的扩展：其它 issue45 测试只派发 composition 事件。
class FakeMouseEvent {
  readonly type: string;
  readonly button: number;
  readonly buttons: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly detail: number;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
  readonly cancelable: boolean;
  defaultPrevented = false;
  target: EventTarget | null = null;
  currentTarget: EventTarget | null = null;

  constructor(
    type: string,
    init: Partial<
      Pick<
        FakeEvent,
        | 'button'
        | 'buttons'
        | 'clientX'
        | 'clientY'
        | 'detail'
        | 'shiftKey'
        | 'ctrlKey'
        | 'altKey'
        | 'metaKey'
        | 'cancelable'
      >
    > = {}
  ) {
    this.type = type;
    this.button = init.button ?? 0;
    this.buttons = init.buttons ?? (this.button === 0 ? 1 : 0);
    this.clientX = init.clientX ?? 0;
    this.clientY = init.clientY ?? 0;
    this.detail = init.detail ?? 1;
    this.shiftKey = init.shiftKey ?? false;
    this.ctrlKey = init.ctrlKey ?? false;
    this.altKey = init.altKey ?? false;
    this.metaKey = init.metaKey ?? false;
    this.cancelable = init.cancelable ?? true;
  }

  preventDefault(): void {
    this.defaultPrevented = true;
  }
}

class FakeWheelEvent extends FakeMouseEvent {
  static readonly DOM_DELTA_PIXEL = 0;
  static readonly DOM_DELTA_LINE = 1;
  static readonly DOM_DELTA_PAGE = 2;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly deltaMode: number;

  constructor(
    type: string,
    init: Partial<
      Pick<
        FakeEvent,
        | 'deltaX'
        | 'deltaY'
        | 'deltaMode'
        | 'clientX'
        | 'clientY'
        | 'shiftKey'
        | 'ctrlKey'
        | 'altKey'
        | 'metaKey'
        | 'cancelable'
      >
    > = {}
  ) {
    super(type, init);
    this.deltaX = init.deltaX ?? 0;
    this.deltaY = init.deltaY ?? 0;
    this.deltaMode = init.deltaMode ?? 0;
  }
}

function installCanvasDom(): FakeDom {
  return installFakeDom({ mouseEvent: FakeMouseEvent, wheelEvent: FakeWheelEvent });
}

// 自动滚动 interval 是 48ms，等两拍足够观察到它是否还在跑。
function waitForAutoScrollTicks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 160));
}

function installLocalFileFetch(): () => void {
  const previousFetch = globalThis.fetch;
  (globalThis as any).fetch = async (input: RequestInfo | URL) => {
    return new Response(Bun.file(String(input)));
  };

  return () => {
    (globalThis as any).fetch = previousFetch;
  };
}

async function loadControllerModule(bindings: FakeBindings, version: number) {
  mock.restore();
  mockGhosttyWasm(bindings);
  mock.module('./render-state', () => {
    const rows = Array.from({ length: 24 }, (_, index) => ({
      y: index,
      dirty: true,
      wrap: false,
      wrapContinuation: false,
      text: index === 0 ? 'mock-canvas-line' : '',
      cells:
        index === 0
          ? [
              {
                x: 0,
                text: 'mock-canvas-line',
                codepoints: Array.from('mock-canvas-line').map((char) => char.codePointAt(0) ?? 32),
                widthKind: 'narrow',
                hasText: true,
                hasHyperlink: false,
                style: {
                  bold: false,
                  italic: false,
                  faint: false,
                  blink: false,
                  inverse: false,
                  invisible: false,
                  strikethrough: false,
                  overline: false,
                  underline: 0,
                },
                fgColor: null,
                bgColor: null,
              },
            ]
          : [],
    }));

    return {
      createRenderState: () => ({
        snapshotVersion: 0,
        disposed: false,
      }),
      updateRenderState: (state: { snapshotVersion: number }) => {
        state.snapshotVersion += 1;
      },
      readRenderSnapshotMeta: () => ({
        cols: 80,
        rows: 24,
        dirty: 'full',
        colors: {
          background: { r: 17, g: 17, b: 17 },
          foreground: { r: 238, g: 238, b: 238 },
          cursor: null,
          palette: Array.from({ length: 256 }, () => ({ r: 0, g: 0, b: 0 })),
        },
        cursor: {
          style: 'block',
          visible: false,
          blinking: false,
          passwordInput: false,
          x: null,
          y: null,
          wideTail: false,
        },
      }),
      iterateRows: function* () {
        yield* rows;
      },
      disposeRenderStateResources: (state: { disposed: boolean }) => {
        state.disposed = true;
      },
    };
  });

  return import(`./terminal.ts?controller=${version}`);
}

afterAll(restoreRealTerminalModules);

describe('GhosttyTerminalController canvas baseline', () => {
  let dom: FakeDom | null = null;
  let importVersion = 0;

  afterEach(() => {
    dom?.restore();
    dom = null;
    mock.restore();
  });

  test('open should render through canvas without formatter fallback', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    importVersion += 1;
    const { createTerminalController } = await loadControllerModule(bindings, importVersion);
    const terminal = await createTerminalController({
      theme: TEST_THEME,
      fontFamily: 'monospace',
      fontSize: 13,
      scrollback: 1000,
    });
    const container = dom.document.createElement('div');
    container.setBoundingClientRect({ width: 960, height: 480 });
    dom.document.body.appendChild(container);

    terminal.open(container as unknown as HTMLElement);
    terminal.write('printf "hello"');
    await dom.flushAnimationFrames();

    expect(
      findElementsByTag(terminal.element as unknown as FakeElement, 'canvas').length
    ).toBeGreaterThan(0);
    expect(bindings.formatViewportCalls).toBe(0);
  });

  test('dispose should cancel queued render frames and remove helper textarea', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    importVersion += 1;
    const { createTerminalController } = await loadControllerModule(bindings, importVersion);
    const terminal = await createTerminalController({
      theme: TEST_THEME,
      fontFamily: 'monospace',
      fontSize: 13,
      scrollback: 1000,
    });
    const container = dom.document.createElement('div');
    container.setBoundingClientRect({ width: 960, height: 480 });
    dom.document.body.appendChild(container);

    terminal.open(container as unknown as HTMLElement);
    terminal.write('queued render');

    expect(dom.pendingAnimationFrames()).toBeGreaterThan(0);

    terminal.dispose();

    expect(dom.cancelledFrames.length).toBeGreaterThan(0);
    expect(
      findElementsByTag(dom.document.body, 'div').some(
        (el) => el.className === 'xterm-helper-textarea'
      )
    ).toBeFalse();
  });

  test('input event should emit committed text when compositionend data is empty', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    importVersion += 1;
    const { createTerminalController } = await loadControllerModule(bindings, importVersion);
    const terminal = await createTerminalController({
      theme: TEST_THEME,
      fontFamily: 'monospace',
      fontSize: 13,
      scrollback: 1000,
    });
    const container = dom.document.createElement('div');
    container.setBoundingClientRect({ width: 960, height: 480 });
    dom.document.body.appendChild(container);

    terminal.open(container as unknown as HTMLElement);

    const received: string[] = [];
    const disposable = terminal.onData((data: string) => {
      received.push(data);
    });

    const textarea = findElementsByTag(dom.document.body, 'div').find(
      (el) => el.className === 'xterm-helper-textarea'
    );
    expect(textarea).toBeDefined();

    if (textarea) {
      textarea.dispatchEvent({ type: 'compositionstart' });
      textarea.textContent = '你';
      textarea.dispatchEvent({ type: 'compositionend', data: '' });
      textarea.dispatchEvent({ type: 'input' });
    }

    expect(received).toEqual(['你']);

    disposable.dispose();
  });

  // Android Gboard 在 contenteditable 上不发 Backspace 的 keydown（报 keyCode 229），
  // 删除一律走 beforeinput 的 deleteContent* inputType 且 data 为空；必须按等价
  // 按键编码补发，否则退格被丢弃。keyCode：Backspace=53，Delete=68。
  test('beforeinput deleteContentBackward should emit Backspace key (Android)', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    importVersion += 1;
    const { createTerminalController } = await loadControllerModule(bindings, importVersion);
    const terminal = await createTerminalController({
      theme: TEST_THEME,
      fontFamily: 'monospace',
      fontSize: 13,
      scrollback: 1000,
    });
    const container = dom.document.createElement('div');
    container.setBoundingClientRect({ width: 960, height: 480 });
    dom.document.body.appendChild(container);

    terminal.open(container as unknown as HTMLElement);

    const received: string[] = [];
    const disposable = terminal.onData((data: string) => {
      received.push(data);
    });

    const textarea = findElementsByTag(dom.document.body, 'div').find(
      (el) => el.className === 'xterm-helper-textarea'
    );
    expect(textarea).toBeDefined();

    if (textarea) {
      // 模拟 Android：keydown 报 229（无操作），随后 beforeinput 携带删除意图
      textarea.dispatchEvent({ type: 'keydown', keyCode: 229, key: 'Unidentified', code: '' });
      textarea.dispatchEvent({
        type: 'beforeinput',
        inputType: 'deleteContentBackward',
        data: null,
      });
    }

    expect(received).toEqual(['key:press:53:0']);

    disposable.dispose();
  });

  test('beforeinput deleteContentForward should emit Delete key (Android)', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    importVersion += 1;
    const { createTerminalController } = await loadControllerModule(bindings, importVersion);
    const terminal = await createTerminalController({
      theme: TEST_THEME,
      fontFamily: 'monospace',
      fontSize: 13,
      scrollback: 1000,
    });
    const container = dom.document.createElement('div');
    container.setBoundingClientRect({ width: 960, height: 480 });
    dom.document.body.appendChild(container);

    terminal.open(container as unknown as HTMLElement);

    const received: string[] = [];
    const disposable = terminal.onData((data: string) => {
      received.push(data);
    });

    const textarea = findElementsByTag(dom.document.body, 'div').find(
      (el) => el.className === 'xterm-helper-textarea'
    );

    if (textarea) {
      textarea.dispatchEvent({
        type: 'beforeinput',
        inputType: 'deleteContentForward',
        data: null,
      });
    }

    expect(received).toEqual(['key:press:68:0']);

    disposable.dispose();
  });

  // Android 的 Enter 同样不发 keydown，换行走 beforeinput 的 insertLineBreak/
  // insertParagraph 且 data 为空。keyCode：Enter=58。
  test('beforeinput insertLineBreak should emit Enter key (Android)', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    importVersion += 1;
    const { createTerminalController } = await loadControllerModule(bindings, importVersion);
    const terminal = await createTerminalController({
      theme: TEST_THEME,
      fontFamily: 'monospace',
      fontSize: 13,
      scrollback: 1000,
    });
    const container = dom.document.createElement('div');
    container.setBoundingClientRect({ width: 960, height: 480 });
    dom.document.body.appendChild(container);

    terminal.open(container as unknown as HTMLElement);

    const received: string[] = [];
    const disposable = terminal.onData((data: string) => {
      received.push(data);
    });

    const textarea = findElementsByTag(dom.document.body, 'div').find(
      (el) => el.className === 'xterm-helper-textarea'
    );

    if (textarea) {
      textarea.dispatchEvent({ type: 'keydown', keyCode: 229, key: 'Unidentified', code: '' });
      textarea.dispatchEvent({ type: 'beforeinput', inputType: 'insertParagraph', data: null });
    }

    expect(received).toEqual(['key:press:58:0']);

    disposable.dispose();
  });

  // 组字过程中的删除（autocorrect 删除待选区）不应发到终端，等 compositionend 统一提交
  test('beforeinput delete during composition should be ignored', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    importVersion += 1;
    const { createTerminalController } = await loadControllerModule(bindings, importVersion);
    const terminal = await createTerminalController({
      theme: TEST_THEME,
      fontFamily: 'monospace',
      fontSize: 13,
      scrollback: 1000,
    });
    const container = dom.document.createElement('div');
    container.setBoundingClientRect({ width: 960, height: 480 });
    dom.document.body.appendChild(container);

    terminal.open(container as unknown as HTMLElement);

    const received: string[] = [];
    const disposable = terminal.onData((data: string) => {
      received.push(data);
    });

    const textarea = findElementsByTag(dom.document.body, 'div').find(
      (el) => el.className === 'xterm-helper-textarea'
    );

    if (textarea) {
      textarea.dispatchEvent({ type: 'compositionstart' });
      textarea.dispatchEvent({
        type: 'beforeinput',
        inputType: 'deleteContentBackward',
        data: null,
        isComposing: true,
      });
    }

    expect(received).toEqual([]);

    disposable.dispose();
  });

  test('wheel should keep local viewport scrolling when mouse reporting and alt-screen are disabled', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    importVersion += 1;
    const { createTerminalController } = await loadControllerModule(bindings, importVersion);
    const terminal = await createTerminalController({
      theme: TEST_THEME,
      fontFamily: 'monospace',
      fontSize: 13,
      scrollback: 1000,
    });
    const container = dom.document.createElement('div');
    container.setBoundingClientRect({ width: 960, height: 480 });
    dom.document.body.appendChild(container);

    terminal.open(container as unknown as HTMLElement);

    const received: string[] = [];
    const disposable = terminal.onData((data: string) => {
      received.push(data);
    });

    (terminal.element as unknown as FakeElement).dispatchEvent(
      new FakeWheelEvent('wheel', { deltaY: 48 }) as unknown as FakeEvent
    );

    expect(received).toEqual([]);
    expect(bindings.scrollDeltaCalls).toHaveLength(1);
    disposable.dispose();
  });

  test('pixel wheel should accumulate before local viewport scrolling', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    importVersion += 1;
    const { createTerminalController } = await loadControllerModule(bindings, importVersion);
    const terminal = await createTerminalController({
      theme: TEST_THEME,
      fontFamily: 'monospace',
      fontSize: 13,
      scrollback: 1000,
    });
    const container = dom.document.createElement('div');
    container.setBoundingClientRect({ width: 960, height: 480 });
    dom.document.body.appendChild(container);

    terminal.open(container as unknown as HTMLElement);

    // cell 高 = round(13 × 1.2) = 16px：每次 6px 像素滚动，累计未满 1 cell 不触发本地滚动。
    const root = terminal.element as unknown as FakeElement;
    root.dispatchEvent(new FakeWheelEvent('wheel', { deltaY: 6 }) as unknown as FakeEvent);
    root.dispatchEvent(new FakeWheelEvent('wheel', { deltaY: 6 }) as unknown as FakeEvent);

    expect(bindings.scrollDeltaCalls).toEqual([]);

    root.dispatchEvent(new FakeWheelEvent('wheel', { deltaY: 6 }) as unknown as FakeEvent);
    expect(bindings.scrollDeltaCalls).toEqual([1]);
  });

  test('line wheel delta should be used directly for viewport scrolling', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    importVersion += 1;
    const { createTerminalController } = await loadControllerModule(bindings, importVersion);
    const terminal = await createTerminalController({
      theme: TEST_THEME,
      fontFamily: 'monospace',
      fontSize: 13,
      scrollback: 1000,
    });
    const container = dom.document.createElement('div');
    container.setBoundingClientRect({ width: 960, height: 480 });
    dom.document.body.appendChild(container);

    terminal.open(container as unknown as HTMLElement);

    (terminal.element as unknown as FakeElement).dispatchEvent(
      new FakeWheelEvent('wheel', {
        deltaY: 3,
        deltaMode: FakeWheelEvent.DOM_DELTA_LINE,
      }) as unknown as FakeEvent
    );

    expect(bindings.scrollDeltaCalls).toEqual([3]);
  });

  test('wheel should emit mouse input when mouse reporting is enabled', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    bindings.modeState?.add(1000);
    importVersion += 1;
    const { createTerminalController } = await loadControllerModule(bindings, importVersion);
    const terminal = await createTerminalController({
      theme: TEST_THEME,
      fontFamily: 'monospace',
      fontSize: 13,
      scrollback: 1000,
    });
    const container = dom.document.createElement('div');
    container.setBoundingClientRect({ width: 960, height: 480 });
    dom.document.body.appendChild(container);

    terminal.open(container as unknown as HTMLElement);

    const screen = findElementByClass(terminal.element as unknown as FakeElement, 'xterm-screen');
    screen?.setBoundingClientRect({ width: 960, height: 480, left: 0, top: 0 });

    const received: string[] = [];
    const disposable = terminal.onData((data: string) => {
      received.push(data);
    });

    (terminal.element as unknown as FakeElement).dispatchEvent(
      new FakeWheelEvent('wheel', { deltaY: 48, clientX: 40, clientY: 30 }) as unknown as FakeEvent
    );

    expect(received.some((item) => item.startsWith('mouse:'))).toBeTrue();
    expect(bindings.scrollDeltaCalls).toEqual([]);
    disposable.dispose();
  });

  test('wheel should be swallowed without input or local scroll on alt-screen without mouse reporting even when 1007 is on', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    bindings.modeState?.add(1007);
    bindings.modeState?.add(1049);
    importVersion += 1;
    const { createTerminalController } = await loadControllerModule(bindings, importVersion);
    const terminal = await createTerminalController({
      theme: TEST_THEME,
      fontFamily: 'monospace',
      fontSize: 13,
      scrollback: 1000,
    });
    const container = dom.document.createElement('div');
    container.setBoundingClientRect({ width: 960, height: 480 });
    dom.document.body.appendChild(container);

    terminal.open(container as unknown as HTMLElement);

    const received: string[] = [];
    const disposable = terminal.onData((data: string) => {
      received.push(data);
    });

    const wheelEvent = new FakeWheelEvent('wheel', {
      deltaY: -48,
      clientX: 40,
      clientY: 30,
    }) as unknown as FakeEvent;
    (terminal.element as unknown as FakeElement).dispatchEvent(wheelEvent);

    expect(received).toEqual([]);
    expect(bindings.scrollDeltaCalls).toEqual([]);
    expect(wheelEvent.defaultPrevented).toBeTrue();
    disposable.dispose();
  });

  test('mouse reporting should win over alt-screen swallowing for wheel routing', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    bindings.modeState?.add(1000);
    bindings.modeState?.add(1007);
    bindings.modeState?.add(1049);
    importVersion += 1;
    const { createTerminalController } = await loadControllerModule(bindings, importVersion);
    const terminal = await createTerminalController({
      theme: TEST_THEME,
      fontFamily: 'monospace',
      fontSize: 13,
      scrollback: 1000,
    });
    const container = dom.document.createElement('div');
    container.setBoundingClientRect({ width: 960, height: 480 });
    dom.document.body.appendChild(container);

    terminal.open(container as unknown as HTMLElement);

    const screen = findElementByClass(terminal.element as unknown as FakeElement, 'xterm-screen');
    screen?.setBoundingClientRect({ width: 960, height: 480, left: 0, top: 0 });

    const received: string[] = [];
    const disposable = terminal.onData((data: string) => {
      received.push(data);
    });

    (terminal.element as unknown as FakeElement).dispatchEvent(
      new FakeWheelEvent('wheel', { deltaY: 48, clientX: 40, clientY: 30 }) as unknown as FakeEvent
    );

    expect(received.some((item) => item.startsWith('mouse:'))).toBeTrue();
    expect(received.some((item) => item.startsWith('key:'))).toBeFalse();
    expect(bindings.scrollDeltaCalls).toEqual([]);
    disposable.dispose();
  });

  test('mouse drag should emit app mouse input instead of local selection when mouse reporting is enabled', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    bindings.modeState?.add(1000);
    importVersion += 1;
    const { createTerminalController } = await loadControllerModule(bindings, importVersion);
    const terminal = await createTerminalController({
      theme: TEST_THEME,
      fontFamily: 'monospace',
      fontSize: 13,
      scrollback: 1000,
    });
    const container = dom.document.createElement('div');
    container.setBoundingClientRect({ width: 960, height: 480 });
    dom.document.body.appendChild(container);

    terminal.open(container as unknown as HTMLElement);
    await dom.flushAnimationFrames();

    const screen = findElementByClass(terminal.element as unknown as FakeElement, 'xterm-screen');
    expect(screen).toBeTruthy();
    screen?.setBoundingClientRect({ width: 960, height: 480, left: 0, top: 0 });

    const received: string[] = [];
    const disposable = terminal.onData((data: string) => {
      received.push(data);
    });

    screen?.dispatchEvent(
      new FakeMouseEvent('mousedown', {
        clientX: 10,
        clientY: 10,
        button: 0,
        buttons: 1,
      }) as unknown as FakeEvent
    );
    ((globalThis as any).window as FakeWindowTarget).dispatchEvent(
      new FakeMouseEvent('mousemove', {
        clientX: 80,
        clientY: 10,
        button: 0,
        buttons: 1,
      }) as unknown as FakeEvent
    );
    ((globalThis as any).window as FakeWindowTarget).dispatchEvent(
      new FakeMouseEvent('mouseup', {
        clientX: 80,
        clientY: 10,
        button: 0,
        buttons: 0,
      }) as unknown as FakeEvent
    );

    expect(received.some((item) => item.startsWith('mouse:'))).toBeTrue();
    expect((globalThis as any).__vibetermE2eTerminalSelectionText ?? null).toBeNull();
    disposable.dispose();
  });

  test('middle and right mouse press should emit app mouse input when mouse reporting is enabled', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    bindings.modeState?.add(1000);
    importVersion += 1;
    const { createTerminalController } = await loadControllerModule(bindings, importVersion);
    const terminal = await createTerminalController({
      theme: TEST_THEME,
      fontFamily: 'monospace',
      fontSize: 13,
      scrollback: 1000,
    });
    const container = dom.document.createElement('div');
    container.setBoundingClientRect({ width: 960, height: 480 });
    dom.document.body.appendChild(container);

    terminal.open(container as unknown as HTMLElement);
    await dom.flushAnimationFrames();

    const screen = findElementByClass(terminal.element as unknown as FakeElement, 'xterm-screen');
    screen?.setBoundingClientRect({ width: 960, height: 480, left: 0, top: 0 });

    screen?.dispatchEvent(
      new FakeMouseEvent('mousedown', {
        clientX: 10,
        clientY: 10,
        button: 1,
        buttons: 4,
      }) as unknown as FakeEvent
    );
    screen?.dispatchEvent(
      new FakeMouseEvent('mousedown', {
        clientX: 20,
        clientY: 20,
        button: 2,
        buttons: 6,
      }) as unknown as FakeEvent
    );

    expect(bindings.mouseEventCalls?.map((item) => item.button)).toEqual([3, 2]);
  });

  test('exported terminal modes can be restored after reset', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    bindings.modeState?.add(1000);
    bindings.modeState?.add(1006);
    bindings.modeState?.add(1049);
    importVersion += 1;
    const { createTerminalController } = await loadControllerModule(bindings, importVersion);
    const terminal = await createTerminalController({
      theme: TEST_THEME,
      fontFamily: 'monospace',
      fontSize: 13,
      scrollback: 1000,
    });
    const snapshot = terminal.exportModeSnapshot?.();

    expect(snapshot).toBeTruthy();
    if (!snapshot) {
      return;
    }

    bindings.modeState?.clear();
    terminal.restoreModeSnapshot?.(snapshot);

    expect(bindings.modeState?.has(1000)).toBeTrue();
    expect(bindings.modeState?.has(1006)).toBeTrue();
    expect(bindings.modeState?.has(1049)).toBeTrue();
  });

  // Retina（dpr=2）下 cssCell 高按物理像素网格对齐可为 .5 步进（13 × 1.2 = 15.6 →
  // round(31.2)/2 = 15.5）。鼠标上报必须与渲染 / hitTest 用同一未取整 cell 尺寸：
  // 取整成 16 后 floor(y/16)+1 从视觉第 ~17 行起行号少 1（opencode 下半屏点击/拖拽偏一行）。
  test('mouse input should pass unrounded cell dimensions to the encoder (dpr=2 half-pixel cell)', async () => {
    dom = installCanvasDom();
    const previousDpr = (globalThis as any).devicePixelRatio;
    (globalThis as any).devicePixelRatio = 2;

    try {
      const bindings = createFakeBindings();
      bindings.modeState?.add(1002);
      bindings.modeState?.add(1006);
      importVersion += 1;
      const { createTerminalController } = await loadControllerModule(bindings, importVersion);
      const terminal = await createTerminalController({
        theme: TEST_THEME,
        fontFamily: 'monospace',
        fontSize: 13,
        scrollback: 1000,
      });
      const container = dom.document.createElement('div');
      container.setBoundingClientRect({ width: 960, height: 640 });
      dom.document.body.appendChild(container);

      terminal.open(container as unknown as HTMLElement);
      await dom.flushAnimationFrames();

      const screen = findElementByClass(terminal.element as unknown as FakeElement, 'xterm-screen');
      expect(screen).toBeTruthy();
      screen?.setBoundingClientRect({ width: 960, height: 640, left: 0, top: 0 });

      // 视觉第 21 行（0-based 20）中部：y = 20.5 × 15.5 = 317.75
      screen?.dispatchEvent(
        new FakeMouseEvent('mousedown', {
          clientX: 5,
          clientY: 317,
          button: 0,
          buttons: 1,
        }) as unknown as FakeEvent
      );

      const call = bindings.mouseEventCalls?.[0] as { y: number; cellHeight: number } | undefined;
      expect(call).toBeDefined();
      if (!call) {
        return;
      }
      expect(call.cellHeight).toBe(15.5);
      // 编码器按 floor(y / cellHeight) + 1 计算 SGR 行号，传入值必须能还原出第 21 行
      expect(Math.floor(call.y / call.cellHeight) + 1).toBe(21);

      terminal.dispose();
    } finally {
      (globalThis as any).devicePixelRatio = previousDpr;
    }
  });

  // 共用装配：开启指定模式、打开终端、定位 screen rect，返回操作句柄
  async function setupMouseTerminal(modes: number[]): Promise<{
    bindings: FakeBindings;
    terminal: any;
    screen: FakeElement | null;
    windowTarget: FakeWindowTarget;
  }> {
    const bindings = createFakeBindings();
    for (const mode of modes) {
      bindings.modeState?.add(mode);
    }
    importVersion += 1;
    const { createTerminalController } = await loadControllerModule(bindings, importVersion);
    const terminal = await createTerminalController({
      theme: TEST_THEME,
      fontFamily: 'monospace',
      fontSize: 13,
      scrollback: 1000,
    });
    const container = dom?.document.createElement('div');
    if (container && dom) {
      container.setBoundingClientRect({ width: 960, height: 480 });
      dom.document.body.appendChild(container);
      terminal.open(container as unknown as HTMLElement);
      await dom.flushAnimationFrames();
    }
    const screen = findElementByClass(terminal.element as unknown as FakeElement, 'xterm-screen');
    screen?.setBoundingClientRect({ width: 960, height: 480, left: 0, top: 0 });
    return {
      bindings,
      terminal,
      screen,
      windowTarget: (globalThis as any).window as FakeWindowTarget,
    };
  }

  // xterm 约定：鼠标上报模式下 Shift+左键拖拽绕过上报、走本地文本选择（唯一的复制入口）
  test('shift+left drag bypasses mouse reporting into local selection', async () => {
    dom = installCanvasDom();
    const { bindings, terminal, screen, windowTarget } = await setupMouseTerminal([1000, 1006]);

    screen?.dispatchEvent(
      new FakeMouseEvent('mousedown', {
        clientX: 10,
        clientY: 8,
        button: 0,
        buttons: 1,
        shiftKey: true,
      }) as unknown as FakeEvent
    );
    windowTarget.dispatchEvent(
      new FakeMouseEvent('mousemove', {
        clientX: 100,
        clientY: 8,
        buttons: 1,
        shiftKey: true,
      }) as unknown as FakeEvent
    );
    windowTarget.dispatchEvent(
      new FakeMouseEvent('mouseup', {
        clientX: 100,
        clientY: 8,
        button: 0,
        buttons: 0,
        shiftKey: true,
      }) as unknown as FakeEvent
    );

    expect(bindings.mouseEventCalls?.length ?? 0).toBe(0);
    expect(terminal.getSelection?.() ?? '').not.toBe('');

    // 无 Shift 的后续拖拽仍走上报（bypass 状态不得泄漏到下一次会话）
    screen?.dispatchEvent(
      new FakeMouseEvent('mousedown', {
        clientX: 10,
        clientY: 8,
        button: 0,
        buttons: 1,
      }) as unknown as FakeEvent
    );
    windowTarget.dispatchEvent(
      new FakeMouseEvent('mouseup', {
        clientX: 10,
        clientY: 8,
        button: 0,
        buttons: 0,
      }) as unknown as FakeEvent
    );
    expect(bindings.mouseEventCalls?.length ?? 0).toBeGreaterThan(0);
  });

  // 拖到窗口外松开鼠标时浏览器不会派发 mouseup：自动滚动必须在下一次
  // buttons=0 的 mousemove 上收尾，否则 48ms 的 interval 会一直滚下去。
  test('drag auto-scroll stops when the mouse button is released outside the window', async () => {
    dom = installCanvasDom();
    const { bindings, screen, windowTarget } = await setupMouseTerminal([]);

    screen?.dispatchEvent(
      new FakeMouseEvent('mousedown', {
        clientX: 10,
        clientY: 8,
        button: 0,
        buttons: 1,
      }) as unknown as FakeEvent
    );
    windowTarget.dispatchEvent(
      new FakeMouseEvent('mousemove', {
        clientX: 10,
        clientY: 900,
        buttons: 1,
      }) as unknown as FakeEvent
    );

    await waitForAutoScrollTicks();
    expect(bindings.scrollDeltaCalls.length).toBeGreaterThan(0);

    windowTarget.dispatchEvent(
      new FakeMouseEvent('mousemove', {
        clientX: 10,
        clientY: 900,
        buttons: 0,
      }) as unknown as FakeEvent
    );
    const afterRelease = bindings.scrollDeltaCalls.length;

    await waitForAutoScrollTicks();
    expect(bindings.scrollDeltaCalls.length).toBe(afterRelease);
  });

  // 真实终端只在跨 cell 时发 motion：同 cell 的 mousemove 必须去重
  test('drag motion within one cell is deduplicated until crossing cells', async () => {
    dom = installCanvasDom();
    const { bindings, screen, windowTarget } = await setupMouseTerminal([1002, 1006]);

    screen?.dispatchEvent(
      new FakeMouseEvent('mousedown', {
        clientX: 10,
        clientY: 8,
        button: 0,
        buttons: 1,
      }) as unknown as FakeEvent
    );
    // 同 cell 内抖动（cell 宽 9 / 高 16）：不得产生新事件
    windowTarget.dispatchEvent(
      new FakeMouseEvent('mousemove', {
        clientX: 12,
        clientY: 9,
        buttons: 1,
      }) as unknown as FakeEvent
    );
    windowTarget.dispatchEvent(
      new FakeMouseEvent('mousemove', {
        clientX: 13,
        clientY: 10,
        buttons: 1,
      }) as unknown as FakeEvent
    );
    // 跨列：产生一条 motion
    windowTarget.dispatchEvent(
      new FakeMouseEvent('mousemove', {
        clientX: 100,
        clientY: 8,
        buttons: 1,
      }) as unknown as FakeEvent
    );
    // 又回到同 cell：不产生
    windowTarget.dispatchEvent(
      new FakeMouseEvent('mousemove', {
        clientX: 103,
        clientY: 9,
        buttons: 1,
      }) as unknown as FakeEvent
    );
    windowTarget.dispatchEvent(
      new FakeMouseEvent('mouseup', {
        clientX: 103,
        clientY: 9,
        button: 0,
        buttons: 0,
      }) as unknown as FakeEvent
    );

    expect(bindings.mouseEventCalls?.map((call) => call.action)).toEqual([
      'press',
      'motion',
      'release',
    ]);
  });

  // 1016（SGR-pixels）语义是像素粒度，同 cell 去重必须停用
  test('sgr-pixels mode (1016) disables motion dedupe', async () => {
    dom = installCanvasDom();
    const { bindings, screen, windowTarget } = await setupMouseTerminal([1002, 1006, 1016]);

    screen?.dispatchEvent(
      new FakeMouseEvent('mousedown', {
        clientX: 10,
        clientY: 8,
        button: 0,
        buttons: 1,
      }) as unknown as FakeEvent
    );
    windowTarget.dispatchEvent(
      new FakeMouseEvent('mousemove', {
        clientX: 12,
        clientY: 9,
        buttons: 1,
      }) as unknown as FakeEvent
    );
    windowTarget.dispatchEvent(
      new FakeMouseEvent('mousemove', {
        clientX: 13,
        clientY: 10,
        buttons: 1,
      }) as unknown as FakeEvent
    );

    expect(bindings.mouseEventCalls?.map((call) => call.action)).toEqual([
      'press',
      'motion',
      'motion',
    ]);
  });

  // 1003 any-event tracking：裸悬停（无按钮）也要上报 motion，且受同 cell 去重约束
  test('hover motion is reported under any-event tracking (1003)', async () => {
    dom = installCanvasDom();
    const { bindings, screen } = await setupMouseTerminal([1003, 1006]);

    screen?.dispatchEvent(
      new FakeMouseEvent('mousemove', {
        clientX: 50,
        clientY: 20,
        buttons: 0,
      }) as unknown as FakeEvent
    );
    screen?.dispatchEvent(
      new FakeMouseEvent('mousemove', {
        clientX: 52,
        clientY: 21,
        buttons: 0,
      }) as unknown as FakeEvent
    );
    screen?.dispatchEvent(
      new FakeMouseEvent('mousemove', {
        clientX: 150,
        clientY: 20,
        buttons: 0,
      }) as unknown as FakeEvent
    );

    const calls = bindings.mouseEventCalls ?? [];
    expect(calls.map((call) => call.action)).toEqual(['motion', 'motion']);
    expect(calls.every((call) => call.anyButtonPressed === false)).toBeTrue();
  });

  test('hover motion with shift held is not reported (local override)', async () => {
    dom = installCanvasDom();
    const { bindings, screen } = await setupMouseTerminal([1003, 1006]);

    screen?.dispatchEvent(
      new FakeMouseEvent('mousemove', {
        clientX: 50,
        clientY: 20,
        buttons: 0,
        shiftKey: true,
      }) as unknown as FakeEvent
    );

    expect(bindings.mouseEventCalls?.length ?? 0).toBe(0);
  });

  test('hover motion is not reported under button-event tracking (1002)', async () => {
    dom = installCanvasDom();
    const { bindings, screen } = await setupMouseTerminal([1002, 1006]);

    screen?.dispatchEvent(
      new FakeMouseEvent('mousemove', {
        clientX: 50,
        clientY: 20,
        buttons: 0,
      }) as unknown as FakeEvent
    );

    expect(bindings.mouseEventCalls?.length ?? 0).toBe(0);
  });

  function hoverAt(screen: FakeElement | null, x: number): void {
    screen?.dispatchEvent(
      new FakeMouseEvent('mousemove', {
        clientX: x,
        clientY: 20,
        buttons: 0,
      }) as unknown as FakeEvent
    );
  }

  // 重连 / 缺口 / rebase：快照落地前终端状态不可信，悬停不得再上报
  test('clearMouseTrackingModes mutes hover until a snapshot restores 1003', async () => {
    dom = installCanvasDom();
    const { bindings, terminal, screen } = await setupMouseTerminal([1003, 1006]);

    hoverAt(screen, 50);
    expect(bindings.mouseEventCalls?.length ?? 0).toBe(1);

    terminal.clearMouseTrackingModes();
    hoverAt(screen, 150);
    hoverAt(screen, 250);
    expect(bindings.mouseEventCalls?.length ?? 0).toBe(1);
    expect(terminal.isMouseReporting()).toBeFalse();
    expect(bindings.modeState?.has(1006)).toBeTrue();

    terminal.restoreModeSnapshot({
      ...terminal.exportModeSnapshot(),
      mouseAny: true,
      mouseSgr: true,
    });
    hoverAt(screen, 350);
    expect(bindings.mouseEventCalls?.length ?? 0).toBe(2);
  });

  test('snapshot without any mouse bits leaves tracking off', async () => {
    dom = installCanvasDom();
    const { bindings, terminal, screen } = await setupMouseTerminal([1003, 1006]);

    terminal.clearMouseTrackingModes();
    terminal.reset();
    hoverAt(screen, 50);

    expect(bindings.mouseEventCalls?.length ?? 0).toBe(0);
    expect(terminal.isMouseReporting()).toBeFalse();
  });

  // 快照重写走 reset()：按下中的上报键、主键手势与待定链接都必须归零，否则之后会发孤立
  // motion / release，或在同一格松开时打开 reset 前的旧链接。
  test('reset clears the whole pointer gesture', async () => {
    dom = installCanvasDom();
    const { terminal, screen } = await setupMouseTerminal([1000, 1006]);
    screen?.dispatchEvent(
      new FakeMouseEvent('mousedown', {
        clientX: 10,
        clientY: 10,
        button: 0,
        buttons: 1,
      }) as unknown as FakeEvent
    );
    const mouse = terminal.input.mouse;
    expect(mouse.primary).toBe('reported');
    expect([...mouse.pressedButtons]).toEqual([1]);
    mouse.pendingLink = {
      line: 0,
      col: 0,
      hit: { kind: 'url', url: 'https://example.com', explicit: true },
    };

    terminal.reset();

    expect(mouse.primary).toBe('none');
    expect(mouse.pressedButtons.size).toBe(0);
    expect(mouse.pendingLink).toBeNull();
  });

  // 内核对 1000/1002/1003 逐位记录：1000h 之后 1003h 两位都在，关掉 1003 后 1000 不得残留
  test('DECRST of the active tracking mode turns tracking off entirely', async () => {
    dom = installCanvasDom();
    const { bindings, terminal, screen } = await setupMouseTerminal([1006]);
    bindings.writeVt = (_terminal: number, data: string) => {
      for (const [, mode, action] of data.matchAll(
        new RegExp(`${String.fromCharCode(27)}\\[\\?(\\d+)([hl])`, 'g')
      )) {
        if (action === 'h') bindings.modeState?.add(Number(mode));
        else bindings.modeState?.delete(Number(mode));
      }
    };

    terminal.write('\x1b[?1000h');
    terminal.write('\x1b[?1003h');
    hoverAt(screen, 50);
    expect(bindings.mouseEventCalls?.length ?? 0).toBe(1);
    expect(bindings.modeState?.has(1000)).toBeFalse();

    terminal.write('\x1b[?1003l');
    hoverAt(screen, 150);

    expect(bindings.mouseEventCalls?.length ?? 0).toBe(1);
    expect(terminal.isMouseReporting()).toBeFalse();
  });

  test('1006l keeps tracking on and only changes the encoding', async () => {
    dom = installCanvasDom();
    const { bindings, terminal, screen } = await setupMouseTerminal([1003, 1006]);
    bindings.writeVt = () => {
      bindings.modeState?.delete(1006);
    };

    terminal.write('\x1b[?1006l');
    hoverAt(screen, 50);

    expect(terminal.isMouseReporting()).toBeTrue();
    expect(bindings.mouseEventCalls?.length ?? 0).toBe(1);
  });

  // 水平滚轮：SGR 按钮 6/7（66/67），仅上报模式消费 deltaX
  test('horizontal wheel emits buttons 6/7 when mouse reporting is enabled', async () => {
    dom = installCanvasDom();
    const { bindings, terminal } = await setupMouseTerminal([1000, 1006]);

    (terminal.element as unknown as FakeElement).dispatchEvent(
      new FakeWheelEvent('wheel', {
        deltaX: 27,
        deltaY: 0,
        clientX: 40,
        clientY: 30,
      }) as unknown as FakeEvent
    );
    // 27px / 9px cell = 3 列 → 3 个按钮 7（向右）
    expect(bindings.mouseEventCalls?.map((call) => call.button)).toEqual([7, 7, 7]);

    (terminal.element as unknown as FakeElement).dispatchEvent(
      new FakeWheelEvent('wheel', {
        deltaX: -9,
        deltaY: 0,
        clientX: 40,
        clientY: 30,
      }) as unknown as FakeEvent
    );
    expect(bindings.mouseEventCalls?.map((call) => call.button)).toEqual([7, 7, 7, 6]);
  });

  test('horizontal wheel is ignored without mouse reporting', async () => {
    dom = installCanvasDom();
    const { bindings, terminal } = await setupMouseTerminal([]);

    (terminal.element as unknown as FakeElement).dispatchEvent(
      new FakeWheelEvent('wheel', {
        deltaX: 48,
        deltaY: 0,
        clientX: 40,
        clientY: 30,
      }) as unknown as FakeEvent
    );

    expect(bindings.mouseEventCalls?.length ?? 0).toBe(0);
    expect(bindings.scrollDeltaCalls).toEqual([]);
  });

  // 触摸手势 API：press/motion/release 三态上报；返回 false = 上报模式未开启
  test('sendTouchMouseEvent reports press/motion/release with left button', async () => {
    dom = installCanvasDom();
    const { bindings, terminal } = await setupMouseTerminal([1002, 1006]);

    expect(terminal.isMouseReporting?.()).toBeTrue();
    expect(terminal.sendTouchMouseEvent?.({ action: 'press', clientX: 10, clientY: 8 })).toBeTrue();
    expect(
      terminal.sendTouchMouseEvent?.({ action: 'motion', clientX: 100, clientY: 8 })
    ).toBeTrue();
    expect(
      terminal.sendTouchMouseEvent?.({ action: 'release', clientX: 100, clientY: 8 })
    ).toBeTrue();

    const calls = bindings.mouseEventCalls ?? [];
    expect(calls.map((call) => call.action)).toEqual(['press', 'motion', 'release']);
    expect(calls.every((call) => call.button === 1)).toBeTrue();
    expect(calls[2]?.anyButtonPressed).toBeFalse();
  });

  test('sendTouchMouseEvent returns false when mouse reporting is off', async () => {
    dom = installCanvasDom();
    const { bindings, terminal } = await setupMouseTerminal([]);

    expect(terminal.isMouseReporting?.()).toBeFalse();
    expect(
      terminal.sendTouchMouseEvent?.({ action: 'press', clientX: 10, clientY: 8 })
    ).toBeFalse();
    expect(bindings.mouseEventCalls?.length ?? 0).toBe(0);
  });

  // 触摸手势被消费后，浏览器随后的 compat 鼠标事件必须被忽略（防 tap 双触发/清掉长按选择）
  test('noteTouchHandled suppresses synthetic mouse events within the window', async () => {
    dom = installCanvasDom();
    const { bindings, terminal, screen } = await setupMouseTerminal([1000, 1006]);

    terminal.noteTouchHandled?.();
    screen?.dispatchEvent(
      new FakeMouseEvent('mousedown', {
        clientX: 10,
        clientY: 8,
        button: 0,
        buttons: 1,
      }) as unknown as FakeEvent
    );
    expect(bindings.mouseEventCalls?.length ?? 0).toBe(0);
  });
});

describe('ghostty render-state bindings', () => {
  afterEach(() => {
    mock.restore();
  });

  test('create, update and dispose render-state resources with reusable iterators', async () => {
    const restoreFetch = installLocalFileFetch();

    try {
      const { getGhosttyBindings } = await import(`./ghostty-wasm.ts?real=${Date.now()}`);
      const {
        createRenderState,
        disposeRenderStateResources,
        iterateRows,
        readRenderSnapshotMeta,
        updateRenderState,
      } = await import(`./render-state.ts?real=${Date.now()}`);

      const bindings = await getGhosttyBindings();
      const terminal = bindings.createTerminal(80, 24, 1000);
      bindings.setTerminalTheme(terminal, TEST_THEME);

      try {
        const renderState = createRenderState(bindings);
        try {
          bindings.writeVt(terminal, 'plain line\r\n\x1b[31mred line\x1b[0m\r\ncursor line\r\n');

          updateRenderState(renderState, terminal);
          const meta = readRenderSnapshotMeta(renderState);
          expect(meta.cols).toBe(80);
          expect(meta.rows).toBe(24);
          expect(meta.dirty).not.toBe('clean');
          expect(meta.colors.background).toEqual({ r: 17, g: 17, b: 17 });
          expect(meta.colors.foreground).toEqual({ r: 238, g: 238, b: 238 });
          expect(meta.cursor.visible).toBeBoolean();

          const firstIteratorHandle = (renderState as any).rowIteratorHandle;
          const firstCellsHandle = (renderState as any).rowCellsHandle;

          const rows = Array.from(iterateRows(renderState));
          expect(rows.length).toBe(24);
          expect(rows.some((row: any) => row.text.includes('plain line'))).toBeTrue();
          expect(rows.some((row: any) => row.text.includes('red line'))).toBeTrue();

          updateRenderState(renderState, terminal);
          expect((renderState as any).rowIteratorHandle).toBe(firstIteratorHandle);
          expect((renderState as any).rowCellsHandle).toBe(firstCellsHandle);
          expect((renderState as any).snapshotVersion).toBeGreaterThan(1);
        } finally {
          disposeRenderStateResources(renderState);
          disposeRenderStateResources(renderState);
        }
      } finally {
        bindings.freeTerminal(terminal);
      }
    } finally {
      restoreFetch();
    }
  });
});

describe('ghostty mouse protocol bindings', () => {
  afterEach(() => {
    mock.restore();
  });

  test('encodes middle press and right release with correct sgr button codes', async () => {
    const restoreFetch = installLocalFileFetch();

    try {
      const { getGhosttyBindings } = await import(`./ghostty-wasm.ts?mouse-sgr=${Date.now()}`);
      const bindings = await getGhosttyBindings();
      const terminal = bindings.createTerminal(80, 24, 1000);
      const mouseEncoder = bindings.createMouseEncoder();

      try {
        bindings.exports.ghostty_terminal_mode_set(terminal, 1000, 1);
        bindings.exports.ghostty_terminal_mode_set(terminal, 1006, 1);

        const middlePress = bindings.encodeMouseEvent(mouseEncoder, terminal, {
          action: 'press',
          button: 3,
          mods: 0,
          x: 50,
          y: 40,
          anyButtonPressed: true,
          screenWidth: 800,
          screenHeight: 600,
          cellWidth: 10,
          cellHeight: 20,
        });
        const rightRelease = bindings.encodeMouseEvent(mouseEncoder, terminal, {
          action: 'release',
          button: 2,
          mods: 0,
          x: 50,
          y: 40,
          anyButtonPressed: false,
          screenWidth: 800,
          screenHeight: 600,
          cellWidth: 10,
          cellHeight: 20,
        });

        expect(middlePress).toBe('\u001b[<1;6;3M'.replace('\\u001b', ''));
        expect(rightRelease).toBe('\u001b[<2;6;3m'.replace('\\u001b', ''));
      } finally {
        bindings.freeMouseEncoder(mouseEncoder);
        bindings.freeTerminal(terminal);
      }
    } finally {
      restoreFetch();
    }
  });

  test('encodes sgr pixels using pixel coordinates instead of cell coordinates', async () => {
    const restoreFetch = installLocalFileFetch();

    try {
      const { getGhosttyBindings } = await import(`./ghostty-wasm.ts?mouse-pixels=${Date.now()}`);
      const bindings = await getGhosttyBindings();
      const terminal = bindings.createTerminal(80, 24, 1000);
      const mouseEncoder = bindings.createMouseEncoder();

      try {
        bindings.exports.ghostty_terminal_mode_set(terminal, 1000, 1);
        bindings.exports.ghostty_terminal_mode_set(terminal, 1016, 1);

        const encoded = bindings.encodeMouseEvent(mouseEncoder, terminal, {
          action: 'press',
          button: 1,
          mods: 0,
          x: 50,
          y: 40,
          anyButtonPressed: true,
          screenWidth: 800,
          screenHeight: 600,
          cellWidth: 10,
          cellHeight: 20,
        });

        expect(encoded).toBe('\u001b[<0;51;41M'.replace('\\u001b', ''));
      } finally {
        bindings.freeMouseEncoder(mouseEncoder);
        bindings.freeTerminal(terminal);
      }
    } finally {
      restoreFetch();
    }
  });

  // cell 尺寸是 float（物理像素网格对齐可产生 .5 步进），编码器必须按精确值换算行列
  test('encodes sgr coordinates from fractional cell dimensions', async () => {
    const restoreFetch = installLocalFileFetch();

    try {
      const { getGhosttyBindings } = await import(`./ghostty-wasm.ts?mouse-frac=${Date.now()}`);
      const bindings = await getGhosttyBindings();
      const terminal = bindings.createTerminal(80, 40, 1000);
      const mouseEncoder = bindings.createMouseEncoder();

      try {
        bindings.exports.ghostty_terminal_mode_set(terminal, 1002, 1);
        bindings.exports.ghostty_terminal_mode_set(terminal, 1006, 1);

        // 视觉第 21 行（0-based 20）中部：y = 20.5 × 15.5 = 317.75；cell 高取整成 16 会算出第 20 行
        const encoded = bindings.encodeMouseEvent(mouseEncoder, terminal, {
          action: 'press',
          button: 1,
          mods: 0,
          x: 5,
          y: 317.75,
          anyButtonPressed: true,
          screenWidth: 960,
          screenHeight: 640,
          cellWidth: 7.5,
          cellHeight: 15.5,
        });

        expect(encoded).toBe('\x1b[<0;1;21M');
      } finally {
        bindings.freeMouseEncoder(mouseEncoder);
        bindings.freeTerminal(terminal);
      }
    } finally {
      restoreFetch();
    }
  });
});

describe('CanvasRenderer', () => {
  let dom: FakeDom | null = null;

  afterEach(() => {
    dom?.restore();
    dom = null;
  });

  test('renders full frames, skips clean frames and tracks dirty rows', async () => {
    dom = installCanvasDom();
    const { CanvasRenderer } = await import(`./canvas-renderer.ts?renderer=${Date.now()}`);
    const screen = dom.document.createElement('div');
    dom.document.body.appendChild(screen);

    const renderer = new CanvasRenderer({
      screenElement: screen as unknown as HTMLElement,
      theme: TEST_THEME,
      fontFamily: 'monospace',
      fontSize: 13,
    });

    const frame = {
      meta: {
        cols: 4,
        rows: 2,
        dirty: 'full' as const,
        colors: {
          background: { r: 17, g: 17, b: 17 },
          foreground: { r: 238, g: 238, b: 238 },
          cursor: { r: 255, g: 255, b: 255 },
          palette: Array.from({ length: 256 }, () => ({ r: 0, g: 0, b: 0 })),
        },
        cursor: {
          style: 'block' as const,
          visible: true,
          blinking: false,
          passwordInput: false,
          x: 1,
          y: 1,
          wideTail: false,
        },
      },
      rows: [
        {
          y: 0,
          dirty: true,
          wrap: false,
          wrapContinuation: false,
          text: 'AB',
          cells: [
            {
              x: 0,
              text: 'A',
              codepoints: [65],
              widthKind: 'narrow' as const,
              hasText: true,
              hasHyperlink: false,
              style: {
                bold: false,
                italic: false,
                faint: false,
                blink: false,
                inverse: false,
                invisible: false,
                strikethrough: false,
                overline: false,
                underline: 0,
              },
              fgColor: null,
              bgColor: null,
            },
            {
              x: 1,
              text: 'B',
              codepoints: [66],
              widthKind: 'narrow' as const,
              hasText: true,
              hasHyperlink: false,
              style: {
                bold: true,
                italic: false,
                faint: false,
                blink: false,
                inverse: false,
                invisible: false,
                strikethrough: false,
                overline: false,
                underline: 1,
              },
              fgColor: { r: 255, g: 0, b: 0 },
              bgColor: null,
            },
          ],
        },
        {
          y: 1,
          dirty: true,
          wrap: false,
          wrapContinuation: false,
          text: 'CD',
          cells: [
            {
              x: 0,
              text: 'C',
              codepoints: [67],
              widthKind: 'narrow' as const,
              hasText: true,
              hasHyperlink: false,
              style: {
                bold: false,
                italic: true,
                faint: false,
                blink: false,
                inverse: false,
                invisible: false,
                strikethrough: true,
                overline: false,
                underline: 0,
              },
              fgColor: null,
              bgColor: null,
            },
            {
              x: 1,
              text: 'D',
              codepoints: [68],
              widthKind: 'narrow' as const,
              hasText: true,
              hasHyperlink: false,
              style: {
                bold: false,
                italic: false,
                faint: false,
                blink: false,
                inverse: false,
                invisible: false,
                strikethrough: false,
                overline: true,
                underline: 0,
              },
              fgColor: null,
              bgColor: { r: 0, g: 128, b: 0 },
            },
          ],
        },
      ],
      cellDimensions: { width: 10, height: 20 },
    };

    renderer.render(frame);
    expect(findElementsByTag(screen, 'canvas').length).toBe(4);
    expect(renderer.getDebugState().lastDrawnRows).toEqual([0, 1]);

    const mainCanvas = findCanvasByLayer(screen, 'main');
    const cursorCanvas = findCanvasByLayer(screen, 'cursor');
    expect(mainCanvas).toBeTruthy();
    expect(cursorCanvas).toBeTruthy();
    expect(
      mainCanvas?.context.operations.some(
        (operation) =>
          operation.type === 'fillText' &&
          (operation.text === 'A' ||
            operation.text === 'B' ||
            operation.text === 'C' ||
            operation.text === 'D')
      )
    ).toBeTruthy();
    expect(
      cursorCanvas?.context.operations.some((operation) => operation.type === 'fillRect')
    ).toBeTruthy();

    renderer.render({
      ...frame,
      meta: {
        ...frame.meta,
        dirty: 'clean',
      },
      rows: frame.rows.map((row) => ({ ...row, dirty: false })),
    });
    expect(renderer.getDebugState().lastDrawnRows).toEqual([]);

    renderer.render({
      ...frame,
      meta: {
        ...frame.meta,
        dirty: 'partial',
      },
      rows: frame.rows.map((row, index) => ({ ...row, dirty: index === 1 })),
    });
    expect(renderer.getDebugState().lastDrawnRows).toEqual([1]);

    renderer.setTheme({
      ...TEST_THEME,
      background: '#222222',
      foreground: '#fafafa',
    });
    renderer.render({
      ...frame,
      meta: {
        ...frame.meta,
        dirty: 'full',
        colors: {
          ...frame.meta.colors,
          background: { r: 34, g: 34, b: 34 },
          foreground: { r: 250, g: 250, b: 250 },
        },
      },
    });
    expect(
      mainCanvas?.context.operations.some(
        (operation) => operation.type === 'fillRect' && operation.fillStyle === 'rgb(34 34 34)'
      )
    ).toBeTruthy();

    renderer.dispose();
    expect(findElementsByTag(screen, 'canvas').length).toBe(0);
  });

  test('draws on integer device pixels with fractional cell size and dpr', async () => {
    dom = installCanvasDom();
    const previousDpr = (globalThis as any).devicePixelRatio;
    (globalThis as any).devicePixelRatio = 2;

    try {
      const { CanvasRenderer } = await import(`./canvas-renderer.ts?renderer-dpr=${Date.now()}`);
      const screen = dom.document.createElement('div');
      dom.document.body.appendChild(screen);

      const renderer = new CanvasRenderer({
        screenElement: screen as unknown as HTMLElement,
        theme: TEST_THEME,
        fontFamily: 'monospace',
        fontSize: 13,
      });

      const cellStyle = {
        bold: false,
        italic: false,
        faint: false,
        blink: false,
        inverse: false,
        invisible: false,
        strikethrough: false,
        overline: false,
        underline: 0,
      };
      renderer.render({
        meta: {
          cols: 4,
          rows: 2,
          dirty: 'full' as const,
          colors: {
            background: { r: 17, g: 17, b: 17 },
            foreground: { r: 238, g: 238, b: 238 },
            cursor: { r: 255, g: 255, b: 255 },
            palette: Array.from({ length: 256 }, () => ({ r: 0, g: 0, b: 0 })),
          },
          cursor: {
            style: 'block' as const,
            visible: true,
            blinking: false,
            passwordInput: false,
            x: 1,
            y: 1,
            wideTail: false,
          },
        },
        rows: [
          {
            y: 1,
            dirty: true,
            wrap: false,
            wrapContinuation: false,
            text: 'AB',
            cells: [
              {
                x: 1,
                text: 'A',
                codepoints: [65],
                widthKind: 'narrow' as const,
                hasText: true,
                hasHyperlink: false,
                style: cellStyle,
                fgColor: null,
                bgColor: { r: 0, g: 128, b: 0 },
              },
              {
                x: 2,
                text: 'B',
                codepoints: [66],
                widthKind: 'narrow' as const,
                hasText: true,
                hasHyperlink: false,
                style: { ...cellStyle, underline: 1, strikethrough: true },
                fgColor: null,
                bgColor: null,
              },
            ],
          },
        ],
        // 模拟真实度量：13px * 1.2 行高 = 15.6，等宽字符 advance 带小数
        cellDimensions: { width: 9.55, height: 15.6 },
        selectionRects: [{ row: 0, x: 1, width: 2 }],
      });

      // deviceCell = round(9.55 * 2) x round(15.6 * 2) = 19 x 31
      const mainCanvas = findCanvasByLayer(screen, 'main');
      expect(mainCanvas?.width).toBe(4 * 19);
      expect(mainCanvas?.height).toBe(2 * 31);
      expect(mainCanvas?.style.width).toBe(`${(4 * 19) / 2}px`);

      const layers = ['main', 'selection', 'cursor'] as const;
      for (const layer of layers) {
        const canvas = findCanvasByLayer(screen, layer);
        const drawOps =
          canvas?.context.operations.filter(
            (operation) => operation.type === 'fillRect' || operation.type === 'fillText'
          ) ?? [];
        if (layer !== 'cursor') {
          expect(drawOps.length).toBeGreaterThan(0);
        }
        for (const operation of drawOps) {
          expect(Number.isInteger(operation.x)).toBeTrue();
          expect(Number.isInteger(operation.y)).toBeTrue();
          if (operation.type === 'fillRect') {
            expect(Number.isInteger(operation.width)).toBeTrue();
            expect(Number.isInteger(operation.height)).toBeTrue();
          }
        }
      }

      // 字号按 dpr 放大，与物理坐标系匹配
      const textOp = mainCanvas?.context.operations.find(
        (operation) => operation.type === 'fillText'
      );
      expect(String(textOp?.font)).toContain('26px');

      renderer.dispose();
    } finally {
      (globalThis as any).devicePixelRatio = previousDpr;
    }
  });

  test('block elements are drawn as exact cell rects instead of font glyphs', async () => {
    dom = installCanvasDom();
    const { CanvasRenderer } = await import(`./canvas-renderer.ts?renderer-block=${Date.now()}`);
    const screen = dom.document.createElement('div');
    dom.document.body.appendChild(screen);

    const renderer = new CanvasRenderer({
      screenElement: screen as unknown as HTMLElement,
      theme: TEST_THEME,
      fontFamily: 'monospace',
      fontSize: 13,
    });

    const cellStyle = {
      bold: false,
      italic: false,
      faint: false,
      blink: false,
      inverse: false,
      invisible: false,
      strikethrough: false,
      overline: false,
      underline: 0,
    };
    const blockCell = (x: number, codepoint: number) => ({
      x,
      text: String.fromCodePoint(codepoint),
      codepoints: [codepoint],
      widthKind: 'narrow' as const,
      hasText: true,
      hasHyperlink: false,
      style: cellStyle,
      fgColor: { r: 255, g: 255, b: 255 },
      bgColor: null,
    });

    renderer.render({
      meta: {
        cols: 4,
        rows: 1,
        dirty: 'full' as const,
        colors: {
          background: { r: 17, g: 17, b: 17 },
          foreground: { r: 238, g: 238, b: 238 },
          cursor: null,
          palette: Array.from({ length: 256 }, () => ({ r: 0, g: 0, b: 0 })),
        },
        cursor: {
          style: 'block' as const,
          visible: false,
          blinking: false,
          passwordInput: false,
          x: null,
          y: null,
          wideTail: false,
        },
      },
      rows: [
        {
          y: 0,
          dirty: true,
          wrap: false,
          wrapContinuation: false,
          text: '▀█▐░',
          cells: [
            blockCell(0, 0x2580),
            blockCell(1, 0x2588),
            blockCell(2, 0x2590),
            blockCell(3, 0x2591),
          ],
        },
      ],
      cellDimensions: { width: 10, height: 20 },
    });

    const operations = findCanvasByLayer(screen, 'main')?.context.operations ?? [];
    expect(operations.filter((operation) => operation.type === 'fillText')).toEqual([]);

    const white = operations.filter(
      (operation) => operation.type === 'fillRect' && operation.fillStyle === 'rgb(255 255 255)'
    );
    const whiteRect = (x: number, y: number, width: number, height: number, globalAlpha = 1) => ({
      type: 'fillRect',
      x,
      y,
      width,
      height,
      fillStyle: 'rgb(255 255 255)',
      globalAlpha,
    });
    expect(white).toEqual([
      whiteRect(0, 0, 10, 10), // ▀ 上半块
      whiteRect(10, 0, 10, 20), // █ 全块
      whiteRect(25, 0, 5, 20), // ▐ 右半块
      whiteRect(30, 0, 10, 20, 0.25), // ░ 前景色 25% alpha 全块
    ]);

    renderer.dispose();
  });

  // issue45 bug 3 红测：dpr 变化 → resize() canvas.width=width 清空 bitmap（HTML5 标准）
  // + dirty='clean' 早退 return（canvas-renderer.ts:158-161）→ 终端空白。
  // 根因见 .sisyphus/evidence/task-1-bug3-trigger-report.md，修复在 Task 8 GREEN。

  test('issue45 bug3 (RED): dpr change + dirty=clean should still redraw all rows', async () => {
    const previousDpr = (globalThis as any).devicePixelRatio;
    (globalThis as any).devicePixelRatio = 1;
    try {
      dom = installCanvasDom();
      const { CanvasRenderer } = await import(
        `./canvas-renderer.ts?issue45-red-clean=${Date.now()}`
      );
      const screen = dom.document.createElement('div');
      dom.document.body.appendChild(screen);

      const renderer = new CanvasRenderer({
        screenElement: screen as unknown as HTMLElement,
        theme: TEST_THEME,
        fontFamily: 'monospace',
        fontSize: 13,
      });

      const cellStyle = {
        bold: false,
        italic: false,
        faint: false,
        blink: false,
        inverse: false,
        invisible: false,
        strikethrough: false,
        overline: false,
        underline: 0,
      };
      const buildRow = (y: number, chars: string, dirty: boolean) => ({
        y,
        dirty,
        wrap: false,
        wrapContinuation: false,
        text: chars,
        cells: chars.split('').map((ch, i) => ({
          x: i,
          text: ch,
          codepoints: [ch.codePointAt(0) ?? 32],
          widthKind: 'narrow' as const,
          hasText: true,
          hasHyperlink: false,
          style: cellStyle,
          fgColor: null,
          bgColor: null,
        })),
      });
      const buildFrame = (dirty: 'full' | 'partial' | 'clean') => ({
        meta: {
          cols: 2,
          rows: 2,
          dirty,
          colors: {
            background: { r: 17, g: 17, b: 17 },
            foreground: { r: 238, g: 238, b: 238 },
            cursor: null,
            palette: Array.from({ length: 256 }, () => ({ r: 0, g: 0, b: 0 })),
          },
          cursor: {
            style: 'block' as const,
            visible: false,
            blinking: false,
            passwordInput: false,
            x: null,
            y: null,
            wideTail: false,
          },
        },
        rows: [buildRow(0, 'AB', dirty !== 'clean'), buildRow(1, 'CD', dirty !== 'clean')],
        cellDimensions: { width: 10, height: 20 },
      });

      renderer.render(buildFrame('full'));
      expect(renderer.getDebugState().lastDrawnRows).toEqual([0, 1]);

      // 模拟 dpr 变化：下次 render 时 resize() 会清空 canvas bitmap
      (globalThis as any).devicePixelRatio = 2;

      // dpr 变化不通知 ghostty 内核 → dirty='clean'；当前实现早退不重画（red）
      renderer.render(buildFrame('clean'));
      const drawnAfterWipe = renderer.getDebugState().lastDrawnRows;
      expect(drawnAfterWipe).toContain(0);
      expect(drawnAfterWipe).toContain(1);

      renderer.dispose();
    } finally {
      (globalThis as any).devicePixelRatio = previousDpr;
    }
  });

  test('issue45 bug3 (GUARD): dpr unchanged + dirty=partial should only redraw the dirty row', async () => {
    // 反向验证：dpr 不变（resize 早退）+ dirty='partial' → 只画脏行。应通过，
    // 证明 Task 8 GREEN 修复不破坏 partial 重绘优化。
    const previousDpr = (globalThis as any).devicePixelRatio;
    (globalThis as any).devicePixelRatio = 1;
    try {
      dom = installCanvasDom();
      const { CanvasRenderer } = await import(
        `./canvas-renderer.ts?issue45-guard-partial=${Date.now()}`
      );
      const screen = dom.document.createElement('div');
      dom.document.body.appendChild(screen);

      const renderer = new CanvasRenderer({
        screenElement: screen as unknown as HTMLElement,
        theme: TEST_THEME,
        fontFamily: 'monospace',
        fontSize: 13,
      });

      const cellStyle = {
        bold: false,
        italic: false,
        faint: false,
        blink: false,
        inverse: false,
        invisible: false,
        strikethrough: false,
        overline: false,
        underline: 0,
      };
      const buildRow = (y: number, chars: string, dirty: boolean) => ({
        y,
        dirty,
        wrap: false,
        wrapContinuation: false,
        text: chars,
        cells: chars.split('').map((ch, i) => ({
          x: i,
          text: ch,
          codepoints: [ch.codePointAt(0) ?? 32],
          widthKind: 'narrow' as const,
          hasText: true,
          hasHyperlink: false,
          style: cellStyle,
          fgColor: null,
          bgColor: null,
        })),
      });
      const baseMeta = {
        cols: 2,
        rows: 2,
        colors: {
          background: { r: 17, g: 17, b: 17 },
          foreground: { r: 238, g: 238, b: 238 },
          cursor: null,
          palette: Array.from({ length: 256 }, () => ({ r: 0, g: 0, b: 0 })),
        },
        cursor: {
          style: 'block' as const,
          visible: false,
          blinking: false,
          passwordInput: false,
          x: null,
          y: null,
          wideTail: false,
        },
      };

      renderer.render({
        meta: { ...baseMeta, dirty: 'full' as const },
        rows: [buildRow(0, 'AB', true), buildRow(1, 'CD', true)],
        cellDimensions: { width: 10, height: 20 },
      });
      expect(renderer.getDebugState().lastDrawnRows).toEqual([0, 1]);

      renderer.render({
        meta: { ...baseMeta, dirty: 'partial' as const },
        rows: [buildRow(0, 'AB', false), buildRow(1, 'CD', true)],
        cellDimensions: { width: 10, height: 20 },
      });
      expect(renderer.getDebugState().lastDrawnRows).toEqual([1]);

      renderer.dispose();
    } finally {
      (globalThis as any).devicePixelRatio = previousDpr;
    }
  });
});

describe('SelectionModel', () => {
  test('supports character drag, word double click, line triple click and serialization', async () => {
    const {
      createEmptySelectionState,
      projectSelectionRects,
      resolvePointerSelection,
      serializeSelectionText,
      updateSelectionFocus,
    } = await import(`./selection-model.ts?selection=${Date.now()}`);

    const lineProvider = (line: number) =>
      lineModelFromText(
        (
          {
            10: 'dragtarget',
            11: 'dbltoken keep',
            12: 'tripline',
          } as Record<number, string>
        )[line] ?? ''
      );

    let selection = resolvePointerSelection(
      createEmptySelectionState(),
      {
        line: 10,
        col: 0,
        mode: 'character',
      },
      lineProvider
    );
    selection = updateSelectionFocus(selection, { line: 10, col: 9 }, lineProvider);
    expect(serializeSelectionText(selection, lineProvider)).toBe('dragtarget');

    const wordSelection = resolvePointerSelection(
      createEmptySelectionState(),
      {
        line: 11,
        col: 2,
        mode: 'word',
      },
      lineProvider
    );
    expect(serializeSelectionText(wordSelection, lineProvider)).toBe('dbltoken');

    const lineSelection = resolvePointerSelection(
      createEmptySelectionState(),
      {
        line: 12,
        col: 3,
        mode: 'line',
      },
      lineProvider
    );
    expect(serializeSelectionText(lineSelection, lineProvider)).toBe('tripline');

    const multiLine = updateSelectionFocus(
      resolvePointerSelection(
        createEmptySelectionState(),
        {
          line: 10,
          col: 4,
          mode: 'character',
        },
        lineProvider
      ),
      { line: 12, col: 3 },
      lineProvider
    );
    expect(serializeSelectionText(multiLine, lineProvider)).toBe('target\ndbltoken keep\ntrip');
    expect(projectSelectionRects(multiLine, 10, 3, lineProvider)).toEqual([
      { row: 0, x: 4, width: 6 },
      { row: 1, x: 0, width: 13 },
      { row: 2, x: 0, width: 4 },
    ]);
  });
});

describe('GhosttyTerminalController clipboard and selection API', () => {
  let dom: FakeDom | null = null;
  let importVersion = 1000;

  afterEach(() => {
    dom?.restore();
    dom = null;
    mock.restore();
  });

  async function setupTerminal(bindings: FakeBindings) {
    importVersion += 1;
    const { createTerminalController } = await loadControllerModule(bindings, importVersion);
    const terminal = await createTerminalController({
      theme: TEST_THEME,
      fontFamily: 'monospace',
      fontSize: 13,
      scrollback: 1000,
    });
    const container = dom!.document.createElement('div');
    container.setBoundingClientRect({ width: 960, height: 480 });
    dom!.document.body.appendChild(container);
    terminal.open(container as unknown as HTMLElement);

    const textarea = findElementsByTag(dom!.document.body, 'div').find(
      (el) => el.className === 'xterm-helper-textarea'
    );
    expect(textarea).toBeDefined();

    const received: string[] = [];
    terminal.onData((data: string) => {
      received.push(data);
    });

    return { terminal, textarea: textarea as FakeElement, received };
  }

  test('copy shortcut should copy once, clear selection, then let Ctrl+C reach the terminal', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    const writes: string[] = [];
    (
      (globalThis as any).navigator.clipboard as { writeText: (text: string) => Promise<void> }
    ).writeText = async (text: string) => {
      writes.push(text);
    };

    const { terminal, textarea, received } = await setupTerminal(bindings);

    expect(terminal.startTouchSelection(4, 4, 'word')).toBeTrue();
    expect(terminal.getSelection()).toBe('mock-canvas-line');

    const firstCtrlC: FakeEvent = { type: 'keydown', key: 'c', code: 'KeyC', ctrlKey: true };
    textarea.dispatchEvent(firstCtrlC);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(firstCtrlC.defaultPrevented).toBeTrue();
    expect(writes).toEqual(['mock-canvas-line']);
    expect(terminal.hasSelection()).toBeFalse();
    expect(received).toEqual([]);

    const secondCtrlC: FakeEvent = { type: 'keydown', key: 'c', code: 'KeyC', ctrlKey: true };
    textarea.dispatchEvent(secondCtrlC);

    expect(secondCtrlC.defaultPrevented).toBeTrue();
    expect(received).toEqual(['key:press:22:0']);
  });

  test('paste shortcuts should bypass key encoding so the browser paste event flows through', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    bindings.encodePaste = (_terminal: number, data: string) => `paste:${data}`;

    const { textarea, received } = await setupTerminal(bindings);

    const ctrlV: FakeEvent = { type: 'keydown', key: 'v', code: 'KeyV', ctrlKey: true };
    textarea.dispatchEvent(ctrlV);
    expect(ctrlV.defaultPrevented).toBeFalse();

    const shiftInsert: FakeEvent = {
      type: 'keydown',
      key: 'Insert',
      code: 'Insert',
      shiftKey: true,
    };
    textarea.dispatchEvent(shiftInsert);
    expect(shiftInsert.defaultPrevented).toBeFalse();

    expect(received).toEqual([]);

    const pasteEvent: FakeEvent = {
      type: 'paste',
      clipboardData: { getData: () => 'hello world' },
    };
    textarea.dispatchEvent(pasteEvent);

    expect(pasteEvent.defaultPrevented).toBeTrue();
    expect(received).toEqual(['paste:hello world']);
  });

  test('touch selection API should drive selection state and notify listeners', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    const { terminal } = await setupTerminal(bindings);

    const notifications: Array<string | null> = [];
    const disposable = terminal.onSelectionChange((text: string | null) => {
      notifications.push(text);
    });

    expect(terminal.startTouchSelection(4, 4, 'word')).toBeTrue();
    terminal.updateTouchSelection(40, 4);
    terminal.endTouchSelection();

    expect(terminal.hasSelection()).toBeTrue();
    expect(terminal.getSelection()).toBe('mock-canvas-line');
    expect(notifications).toEqual(['mock-canvas-line']);

    terminal.clearSelection();

    expect(terminal.hasSelection()).toBeFalse();
    expect(terminal.getSelection()).toBe('');
    expect(notifications).toEqual(['mock-canvas-line', null]);

    disposable.dispose();
  });

  test('getSelectionViewportRect returns the visible selection union in client coordinates', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    const { terminal } = await setupTerminal(bindings);
    const screen = findElementByClass(terminal.element as unknown as FakeElement, 'xterm-screen');
    screen?.setBoundingClientRect({ width: 960, height: 480, left: 12, top: 24 });

    expect(terminal.getSelectionViewportRect()).toBeNull();

    expect(terminal.startTouchSelection(16, 28, 'word')).toBeTrue();
    terminal.endTouchSelection();

    const cell = terminal.cellDimensions();
    const rect = terminal.getSelectionViewportRect();
    expect(rect).not.toBeNull();
    expect(rect!.width).toBeGreaterThan(0);
    expect(rect!.height).toBe(cell.height);
    expect(rect!.left).toBeGreaterThanOrEqual(12);
    expect(rect!.top).toBeGreaterThanOrEqual(24);

    terminal.clearSelection();
    expect(terminal.getSelectionViewportRect()).toBeNull();
  });

  test('render suspension defers parsing and paints exactly once on resume', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    const written: Array<string | Uint8Array> = [];
    let fullRenders = 0;
    const writeVt = bindings.writeVt;
    bindings.writeVt = (terminal, data) => {
      written.push(data);
      writeVt(terminal, data);
    };
    const readScrollbar = bindings.readScrollbar;
    bindings.readScrollbar = (...args: any[]) => {
      fullRenders += 1;
      return readScrollbar(...args);
    };
    const { terminal } = await setupTerminal(bindings);
    await dom.flushAnimationFrames();
    const rendersBeforeSuspend = fullRenders;

    terminal.setRenderSuspended(true);
    terminal.write('output ');
    terminal.write('while hidden');
    terminal.refresh();
    terminal.forceFullRepaint();

    expect(written).toEqual([]);
    expect(fullRenders).toBe(rendersBeforeSuspend);
    expect(dom.pendingAnimationFrames()).toBe(0);

    terminal.setRenderSuspended(false);

    expect(written).toEqual(['output while hidden']);
    expect(fullRenders).toBe(rendersBeforeSuspend + 1);
    terminal.dispose();
  });

  test('hidden output is parsed before resize and mode export', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    const calls: string[] = [];
    bindings.writeVt = (_terminal: number, data: string) => {
      calls.push(`write:${data}`);
      if (data.includes('\x1b[?1003h')) bindings.modeState?.add(1003);
    };
    const resizeTerminal = bindings.resizeTerminal;
    bindings.resizeTerminal = (...args: any[]) => {
      calls.push('resize');
      return resizeTerminal(...args);
    };
    const { terminal } = await setupTerminal(bindings);

    terminal.setRenderSuspended(true);
    terminal.write('before resize');
    terminal.resize(terminal.cols + 2, terminal.rows);
    terminal.write('\x1b[?1003h');
    expect(terminal.exportModeSnapshot().mouseAny).toBeTrue();
    terminal.write('still hidden');

    expect(calls).toEqual(['write:before resize', 'resize', 'write:\x1b[?1003h']);
    terminal.dispose();
  });

  test('reset discards hidden output and re-arms the overflow hook', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    const written: Array<string | Uint8Array> = [];
    bindings.writeVt = (_terminal: number, data: string | Uint8Array) => {
      written.push(data);
    };
    const { terminal } = await setupTerminal(bindings);
    let overflows = 0;
    terminal.onOutputOverflow(() => {
      overflows += 1;
    });
    const huge = new Uint8Array(4 * 1024 * 1024 + 1);

    terminal.setRenderSuspended(true);
    terminal.write('stale');
    terminal.reset();
    terminal.write(huge);
    terminal.write(huge);
    expect(overflows).toBe(1);

    terminal.reset();
    terminal.write('snapshot');
    terminal.write(huge);
    expect(overflows).toBe(2);

    terminal.reset();
    terminal.write('fresh snapshot');
    terminal.setRenderSuspended(false);
    expect(written).toEqual(['fresh snapshot']);
    terminal.dispose();
  });

  test('恢复可见时解析积压抛错：渲染照样恢复，不留撕裂状态（R3 P2-5）', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    bindings.writeVt = (_terminal: number, data: string | Uint8Array) => {
      if (data === 'poison') throw new Error('vt parse failed');
    };
    const { terminal } = await setupTerminal(bindings);
    const coordinator = terminal.renderCoordinator;
    const suspendCalls: boolean[] = [];
    const setRenderSuspended = coordinator.setRenderSuspended.bind(coordinator);
    coordinator.setRenderSuspended = (suspended: boolean) => {
      suspendCalls.push(suspended);
      setRenderSuspended(suspended);
    };

    terminal.setRenderSuspended(true);
    terminal.write('poison');
    expect(() => terminal.setRenderSuspended(false)).toThrow('vt parse failed');

    expect(suspendCalls).toEqual([true, false]);
    terminal.dispose();
  });

  test('frameEnded reaches the render coordinator for ESU tails and BSU→ESU transitions', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    bindings.writeVt = (_terminal: number, data: string) => {
      const begin = data.lastIndexOf('\x1b[?2026h');
      const end = data.lastIndexOf('\x1b[?2026l');
      if (begin > end) bindings.modeState?.add(2026);
      else if (end > begin) bindings.modeState?.delete(2026);
    };
    const { terminal } = await setupTerminal(bindings);
    const frames: boolean[] = [];
    const coordinator = terminal.renderCoordinator;
    const noteOutput = coordinator.noteOutput.bind(coordinator);
    coordinator.noteOutput = (frameEnded = false) => {
      frames.push(frameEnded);
      noteOutput(frameEnded);
    };

    terminal.write('plain');
    terminal.write('\x1b[?2026hframe\x1b[?2026l');
    terminal.write('\x1b[?2026hpart');
    terminal.write('rest\x1b[?2026l\x1b[?25h');
    terminal.setRenderSuspended(true);
    terminal.write('\x1b[?2026hhidden');
    terminal.write('\x1b[?2026l');
    terminal.setRenderSuspended(false);

    expect(frames).toEqual([false, true, false, true, true]);
    terminal.dispose();
  });

  // 拖拽热路径：每个 mousemove 曾同步跑一遍完整渲染（重扫全部行 / 重算选区文本）。
  // 现在只排一帧选区层重绘，全渲染仍由输出、自动滚动、松手等真正的内容变化驱动。
  test('拖拽中的移动只排选区帧，输出与松手仍走全渲染', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    // readScrollbar 每次全渲染恰好调用一次，用作全渲染计数器。
    let fullRenders = 0;
    const readScrollbar = bindings.readScrollbar;
    bindings.readScrollbar = (...args: any[]) => {
      fullRenders += 1;
      return readScrollbar(...args);
    };
    const { terminal } = await setupTerminal(bindings);
    await dom.flushAnimationFrames();

    expect(terminal.startTouchSelection(4, 4, 'character')).toBeTrue();
    const afterBegin = fullRenders;

    terminal.updateTouchSelection(40, 4);
    terminal.updateTouchSelection(80, 4);
    terminal.updateTouchSelection(81, 4);
    expect(fullRenders).toBe(afterBegin);
    expect(dom.pendingAnimationFrames()).toBe(1);

    await dom.flushAnimationFrames();
    expect(fullRenders).toBe(afterBegin);
    expect((globalThis as any).__vibetermE2eTerminalSelectionText ?? null).not.toBeNull();

    // 拖拽期间到达的输出必须照常全渲染。
    terminal.write('output during drag');
    await dom.flushAnimationFrames();
    expect(fullRenders).toBeGreaterThan(afterBegin);

    terminal.endTouchSelection();
  });

  // 分屏回归：同一页挂多个控制器时，__vibetermE2eTerminalSelectionText 是唯一的全局探针，
  // 每个控制器每帧都会写它。空闲 pane 的任意一帧曾把有选区 pane 的探针抹成 null，而渲染
  // 循环按需调度、本 pane 空闲后不会再写回来，探针就永久停在 null
  //（e2e terminal-selection-canvas「双击选词」在满负载全量运行下随机读到 null）。
  test('an idle controller frame must not erase the selection probe owned by another pane', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    importVersion += 1;
    const { createTerminalController } = await loadControllerModule(bindings, importVersion);

    const activeDom = dom;
    const openPane = async () => {
      const terminal = await createTerminalController({
        theme: TEST_THEME,
        fontFamily: 'monospace',
        fontSize: 13,
        scrollback: 1000,
      });
      const container = activeDom.document.createElement('div');
      container.setBoundingClientRect({ width: 960, height: 480 });
      activeDom.document.body.appendChild(container);
      terminal.open(container as unknown as HTMLElement);
      return terminal;
    };

    const paneA = await openPane();
    const paneB = await openPane();
    const probe = () => (globalThis as any).__vibetermE2eTerminalSelectionText ?? null;

    expect(paneA.startTouchSelection(4, 4, 'word')).toBeTrue();
    paneA.endTouchSelection();
    expect(probe()).toBe('mock-canvas-line');

    paneB.refresh();
    expect(probe()).toBe('mock-canvas-line');

    // 归属者自己清空仍然生效
    paneA.clearSelection();
    expect(probe()).toBeNull();

    // 归属释放后，另一个 pane 能正常接管探针，且原归属者的空闲帧不再抹掉它
    expect(paneB.startTouchSelection(4, 4, 'word')).toBeTrue();
    expect(probe()).toBe('mock-canvas-line');
    paneA.refresh();
    expect(probe()).toBe('mock-canvas-line');

    // 归属者被销毁时释放探针
    paneB.dispose();
    expect(probe()).toBeNull();
  });

  // Bug 1: resize cols/rows 未变时不应清 selection（geometry effect 抖动导致无效 resize）
  test('resize with unchanged cols/rows should preserve selection', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    const { terminal } = await setupTerminal(bindings);

    expect(terminal.startTouchSelection(4, 4, 'word')).toBeTrue();
    expect(terminal.hasSelection()).toBeTrue();

    const colsBefore = (terminal as any).cols;
    const rowsBefore = (terminal as any).rows;

    terminal.resize(colsBefore, rowsBefore);

    expect(terminal.hasSelection()).toBeTrue();
  });

  // e2e（apps/fe/tests）把 controller 当作 window.__vibetermE2eXterm 直接读这些入口做
  // 光标/行列对齐校验。它们必须是公开只读接口，不能退化成内部字段。
  test('cellDimensions should expose the live cell object shared with _core', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    const { terminal } = await setupTerminal(bindings);

    const cell = terminal.cellDimensions();

    expect(cell).toBeTruthy();
    expect(cell.width).toBeGreaterThan(0);
    expect(cell.height).toBeGreaterThan(0);
    // 与 xterm 兼容字段同一引用：测量结果就地写入，两侧永远一致
    expect(cell).toBe(terminal._core._renderService.dimensions.css.cell);
    expect(terminal.cellDimensions()).toBe(cell);
  });

  test('lastCursor should expose the cursor of the latest render snapshot', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    const { terminal } = await setupTerminal(bindings);

    // 每帧重新取快照：刷新后必须是新的光标对象，而不是某个常量
    const before = terminal.lastCursor;
    terminal.refresh();
    expect(terminal.lastCursor).not.toBe(before);

    expect(terminal.lastCursor).toEqual({
      style: 'block',
      visible: false,
      blinking: false,
      passwordInput: false,
      x: null,
      y: null,
      wideTail: false,
    });
    // 同一帧的视口几何（e2e 诊断读它定位渲染错位）
    expect(terminal.lastViewportRows).toBe(24);
    expect(terminal.lastRenderedRows).toHaveLength(24);
    expect(terminal.terminalHandle).toBe(1);
  });

  // 守卫：apps/fe/tests 通过 window.__vibetermE2eXterm 直接读下列成员做对齐校验与失败诊断。
  // 它们不在 CompatibleTerminalLike 的必选部分，重构时最容易被无声删掉（曾因此挂掉
  // terminal-render-regressions / terminal-mouse-row-alignment 两个 e2e）。
  test('controller should keep every member the e2e probes read', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    const { terminal } = await setupTerminal(bindings);
    terminal.refresh();

    const probe = terminal as unknown as Record<string, unknown>;
    for (const method of [
      'write',
      'resize',
      'scrollToTop',
      'scrollToBottom',
      'getSelection',
      'exportModeSnapshot',
      'cellDimensions',
      'setRenderSuspended',
    ]) {
      expect(typeof probe[method]).toBe('function');
    }

    expect(typeof terminal.cols).toBe('number');
    expect(typeof terminal.rows).toBe('number');
    expect(typeof terminal.lastViewportRows).toBe('number');
    expect(typeof terminal.terminalHandle).toBe('number');
    expect(Array.isArray(terminal.lastRenderedRows)).toBeTrue();
    expect(terminal.lastCursor).not.toBeUndefined();
    expect(terminal.textarea).toBeTruthy();
    expect(probe.bindings).toBeTruthy();

    const active = terminal.buffer.active;
    expect(typeof active.baseY).toBe('number');
    expect(typeof active.viewportY).toBe('number');
    expect(typeof active.length).toBe('number');
    expect(typeof active.getLine).toBe('function');
    expect(terminal._core._renderService.dimensions.css.cell).toBeTruthy();
  });

  // resize 先写 cols/rows 再调 WASM：WASM 抛错后控制器尺寸与内核尺寸永久错位，
  // 且同尺寸重试会被开头的相等判断早退掉，永远修不回来。
  test('failed WASM resize should keep cols/rows so the same size can be retried', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    const attempts: Array<{ cols: number; rows: number }> = [];
    let failResize = false;
    bindings.resizeTerminal = (_terminal: number, cols: number, rows: number) => {
      attempts.push({ cols, rows });
      if (failResize) {
        throw new Error('wasm resize failed');
      }
    };

    const { terminal } = await setupTerminal(bindings);
    attempts.length = 0;

    const colsBefore = terminal.cols;
    const rowsBefore = terminal.rows;
    failResize = true;

    expect(() => {
      terminal.resize(colsBefore + 10, rowsBefore + 5);
    }).toThrow('wasm resize failed');
    expect(terminal.cols).toBe(colsBefore);
    expect(terminal.rows).toBe(rowsBefore);

    failResize = false;
    terminal.resize(colsBefore + 10, rowsBefore + 5);

    expect(attempts).toEqual([
      { cols: colsBefore + 10, rows: rowsBefore + 5 },
      { cols: colsBefore + 10, rows: rowsBefore + 5 },
    ]);
    expect(terminal.cols).toBe(colsBefore + 10);
    expect(terminal.rows).toBe(rowsBefore + 5);
  });

  // resize 会重排软换行与 scrollback 行号，按绝对行号缓存的行模型全部作废；
  // 不清缓存则选择文本 / 高亮 / 链接检测会读到 resize 前的模型。
  test('successful resize should invalidate the absolute-row line cache', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    let viewportOffset = 0;
    bindings.readScrollbar = () => ({
      total: 24 + viewportOffset,
      offset: viewportOffset,
      len: 24,
    });

    const { terminal } = await setupTerminal(bindings);
    // 白盒探针：行模型缓存归 TerminalRenderCoordinator 所有，直接问它取该绝对行的模型
    const firstCellOf = (line: number): string | null =>
      (
        terminal as unknown as {
          renderCoordinator: { getLineModel: (line: number) => { colChars: (string | null)[] } };
        }
      ).renderCoordinator.getLineModel(line).colChars[0] ?? null;

    expect(firstCellOf(0)).toBe('mock-canvas-line');

    viewportOffset = 10;
    terminal.refresh();
    // 行 0 已滚出视口，此时只可能来自绝对行缓存
    expect(firstCellOf(0)).toBe('mock-canvas-line');

    terminal.resize(terminal.cols + 4, terminal.rows);

    expect(firstCellOf(0)).toBeNull();
  });

  // 起手点必然落在选择表面内，不该有自动滚动；退化尺寸（隐藏面板 / 0 高度）下若在
  // begin 里起 interval，就再没有指针输入能喂停它，会一直滚 + 一直渲染。
  test('starting a selection should not leave an auto-scroll interval running', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    const { terminal } = await setupTerminal(bindings);

    expect(terminal.startTouchSelection(4, 4, 'word')).toBeTrue();

    await waitForAutoScrollTicks();

    expect(bindings.scrollDeltaCalls.length).toBe(0);
  });

  // 拖拽中途销毁终端：WASM 句柄与 render-state 已释放，残留的 interval 再回调
  // 就会打到悬空资源（TypeError: resources.bindings is undefined）。
  test('dispose during drag auto-scroll should clear the interval', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    const { terminal } = await setupTerminal(bindings);
    const screen = findElementByClass(terminal.element as unknown as FakeElement, 'xterm-screen');
    screen?.setBoundingClientRect({ width: 960, height: 480, left: 0, top: 0 });

    expect(terminal.startTouchSelection(4, 4, 'word')).toBeTrue();
    terminal.updateTouchSelection(4, 900);

    await waitForAutoScrollTicks();
    expect(bindings.scrollDeltaCalls.length).toBeGreaterThan(0);

    terminal.dispose();
    const afterDispose = bindings.scrollDeltaCalls.length;

    await waitForAutoScrollTicks();
    expect(bindings.scrollDeltaCalls.length).toBe(afterDispose);
    expect(terminal.startTouchSelection(4, 4, 'word')).toBeFalse();
  });

  test('resize with changed cols/rows should clear selection', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    const { terminal } = await setupTerminal(bindings);

    expect(terminal.startTouchSelection(4, 4, 'word')).toBeTrue();
    expect(terminal.hasSelection()).toBeTrue();

    const colsBefore = (terminal as any).cols;
    const rowsBefore = (terminal as any).rows;

    terminal.resize(colsBefore + 10, rowsBefore + 5);

    expect(terminal.hasSelection()).toBeFalse();
  });
});

// 模式查询是 WASM 导出调用 + 临时内存 alloc/free，而悬停 / 滚轮每个事件要查最多 7 个模式。
// 缓存按「代」失效：写入 VT、reset、resize、模式快照恢复都必须 bump，两次写入之间只查一轮。
describe('GhosttyTerminalController 模式查询缓存', () => {
  let dom: FakeDom | null = null;
  let importVersion = 9000;

  afterEach(() => {
    dom?.restore();
    dom = null;
    mock.restore();
  });

  function countModeQueries(bindings: FakeBindings): { modeQueries: number } {
    const counter = { modeQueries: 0 };
    const original = bindings.isTerminalModeEnabled;
    bindings.isTerminalModeEnabled = (...args: any[]): boolean => {
      counter.modeQueries += 1;
      return original(...args);
    };
    return counter;
  }

  async function openTerminal(bindings: FakeBindings): Promise<{
    terminal: any;
    screen: FakeElement | null;
  }> {
    importVersion += 1;
    const { createTerminalController } = await loadControllerModule(bindings, importVersion);
    const terminal = await createTerminalController({
      theme: TEST_THEME,
      fontFamily: 'monospace',
      fontSize: 13,
      scrollback: 1000,
    });
    const container = dom?.document.createElement('div');
    if (container && dom) {
      container.setBoundingClientRect({ width: 960, height: 480 });
      dom.document.body.appendChild(container);
      terminal.open(container as unknown as HTMLElement);
    }

    const screen = findElementByClass(terminal.element as unknown as FakeElement, 'xterm-screen');
    screen?.setBoundingClientRect({ width: 960, height: 480, left: 0, top: 0 });
    return { terminal, screen };
  }

  function hover(screen: FakeElement | null, clientX: number, clientY: number): void {
    screen?.dispatchEvent(
      new FakeMouseEvent('mousemove', { clientX, clientY, buttons: 0 }) as unknown as FakeEvent
    );
  }

  test('两次写入之间的悬停风暴不再产生额外的 WASM 模式查询', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    const counter = countModeQueries(bindings);
    const { terminal, screen } = await openTerminal(bindings);

    terminal.write('hello');
    counter.modeQueries = 0;

    hover(screen, 10, 10);
    const afterFirstHover = counter.modeQueries;
    expect(afterFirstHover).toBeGreaterThan(0);

    for (let index = 0; index < 30; index += 1) {
      hover(screen, 10 + index, 10 + index);
    }

    expect(counter.modeQueries).toBe(afterFirstHover);
    terminal.dispose();
  });

  test('写入 VT 改动模式后缓存立即作废', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    bindings.writeVt = () => {
      bindings.modeState?.add(1000);
    };
    const { terminal } = await openTerminal(bindings);

    expect(terminal.isMouseReporting()).toBeFalse();
    terminal.write('enable-mouse-reporting');

    expect(terminal.isMouseReporting()).toBeTrue();
    terminal.dispose();
  });

  // xterm.js 与 ghostty 内核退出备用屏都不动跟踪模式；VibeTerm 按输出流里的 DECRST 47/1047/1049
  // 主动关掉，免得 TUI 的上报泄漏给 shell。判定看字节本身，备用屏起点按创建时的内核状态校准。
  test('退出 alt-screen 仍会清掉鼠标上报模式', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    bindings.modeState?.add(1049);
    bindings.modeState?.add(1000);
    bindings.writeVt = (_terminal: number, data: string) => {
      if (data.includes('\x1b[?1049l')) bindings.modeState?.delete(1049);
    };
    const { terminal } = await openTerminal(bindings);

    expect(terminal.isMouseReporting()).toBeTrue();
    terminal.write('\x1b[?1049l');

    expect(bindings.modeState?.has(1000)).toBeFalse();
    expect(terminal.isMouseReporting()).toBeFalse();
    terminal.dispose();
  });

  test('resize 与 reset 都会作废模式缓存', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    const counter = countModeQueries(bindings);
    const { terminal } = await openTerminal(bindings);

    expect(terminal.isMouseReporting()).toBeFalse();
    counter.modeQueries = 0;
    expect(terminal.isMouseReporting()).toBeFalse();
    expect(counter.modeQueries).toBe(0);

    terminal.resize(terminal.cols + 4, terminal.rows);
    expect(terminal.isMouseReporting()).toBeFalse();
    expect(counter.modeQueries).toBeGreaterThan(0);

    const afterResize = counter.modeQueries;
    terminal.reset();
    expect(terminal.isMouseReporting()).toBeFalse();
    expect(counter.modeQueries).toBeGreaterThan(afterResize);
    terminal.dispose();
  });
});

// follower（他人拥有 PTY 尺寸）时的平移视口：本地保留权威 cols×rows 完整绘制，
// .xterm-viewport 兼任平移视口、.xterm-screen 兼任内容表面；关闭时 DOM 与以往一致。
describe('GhosttyTerminalController 平移视口', () => {
  let dom: FakeDom | null = null;
  let importVersion = 12000;

  afterEach(() => {
    dom?.restore();
    dom = null;
    mock.restore();
  });

  // render-state mock 恒报 80×24；容器 300×200 → cell 9×16 时内容表面 720×384，两轴都超尺寸。
  const CONTAINER_WIDTH = 300;
  const CONTAINER_HEIGHT = 200;
  const CONTENT_WIDTH = 720;
  const CONTENT_HEIGHT = 384;

  async function openTerminal(bindings: FakeBindings): Promise<{
    terminal: any;
    root: FakeElement;
    viewport: FakeElement;
    screen: FakeElement;
  }> {
    importVersion += 1;
    const { createTerminalController } = await loadControllerModule(bindings, importVersion);
    const terminal = await createTerminalController({
      theme: TEST_THEME,
      fontFamily: 'monospace',
      fontSize: 13,
      scrollback: 1000,
    });
    const activeDom = dom as FakeDom;
    const container = activeDom.document.createElement('div');
    container.setBoundingClientRect({ width: CONTAINER_WIDTH, height: CONTAINER_HEIGHT });
    activeDom.document.body.appendChild(container);
    terminal.open(container as unknown as HTMLElement);
    await activeDom.flushAnimationFrames();

    const root = terminal.element as unknown as FakeElement;
    return {
      terminal,
      root,
      viewport: findElementByClass(root, 'xterm-viewport') as FakeElement,
      screen: findElementByClass(root, 'xterm-screen') as FakeElement,
    };
  }

  // fake DOM 没有布局：按真实布局规则把内容表面的 CSS 尺寸喂成平移视口的可滚尺寸。
  function syncPanLayout(viewport: FakeElement, screen: FakeElement): void {
    viewport.clientWidth = CONTAINER_WIDTH;
    viewport.clientHeight = CONTAINER_HEIGHT;
    viewport.scrollWidth = Math.max(CONTAINER_WIDTH, Number.parseFloat(screen.style.width) || 0);
    viewport.scrollHeight = Math.max(CONTAINER_HEIGHT, Number.parseFloat(screen.style.height) || 0);
  }

  test('关闭时 DOM 与样式与以往完全一致', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    const { terminal, viewport, screen } = await openTerminal(bindings);

    expect(viewport.style.overflow).toBe('hidden');
    expect(viewport.style.touchAction).toBeUndefined();
    expect(viewport.dataset.panViewport).toBeUndefined();
    expect(screen.style.width).toBe('100%');
    expect(screen.style.height).toBe('100%');
    expect(terminal.panMetrics()).toBeNull();
    expect(terminal.panBy(50, 50)).toEqual({ deltaX: 0, deltaY: 0 });
    terminal.dispose();
  });

  test('打开后内容表面等于 cols×cellW / rows×cellH，且平移视口两轴可滚', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    const { terminal, viewport, screen } = await openTerminal(bindings);

    terminal.setViewportPan(true);
    syncPanLayout(viewport, screen);

    expect(viewport.style.overflow).toBe('auto');
    expect(viewport.style.overscrollBehavior).toBe('contain');
    expect(viewport.dataset.panViewport).toBe('true');
    expect(screen.style.width).toBe(`${CONTENT_WIDTH}px`);
    expect(screen.style.height).toBe(`${CONTENT_HEIGHT}px`);
    expect(viewport.scrollWidth).toBeGreaterThan(viewport.clientWidth);
    expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight);
    expect(terminal.panMetrics()).toEqual({
      scrollLeft: 0,
      scrollTop: 0,
      overflowX: CONTENT_WIDTH - CONTAINER_WIDTH,
      overflowY: CONTENT_HEIGHT - CONTAINER_HEIGHT,
    });
    terminal.dispose();
  });

  test('内容表面放得下时不产生任何可滚溢出', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    const { terminal, viewport, screen } = await openTerminal(bindings);

    terminal.setViewportPan(true);
    // 容器反过来比内容大：scrollWidth/Height 与 client 相等，即无滚动条
    viewport.clientWidth = CONTENT_WIDTH + 40;
    viewport.clientHeight = CONTENT_HEIGHT + 40;
    viewport.scrollWidth = Math.max(viewport.clientWidth, Number.parseFloat(screen.style.width));
    viewport.scrollHeight = Math.max(viewport.clientHeight, Number.parseFloat(screen.style.height));

    expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth);
    expect(viewport.scrollHeight).toBeLessThanOrEqual(viewport.clientHeight);
    expect(terminal.panMetrics()).toEqual({
      scrollLeft: 0,
      scrollTop: 0,
      overflowX: 0,
      overflowY: 0,
    });
    terminal.dispose();
  });

  test('panBy 夹取到可滚范围内并回报真正落地的位移', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    const { terminal, viewport, screen } = await openTerminal(bindings);

    terminal.setViewportPan(true);
    syncPanLayout(viewport, screen);

    expect(terminal.panBy(120, 60)).toEqual({ deltaX: 120, deltaY: 60 });
    expect(viewport.scrollLeft).toBe(120);
    expect(viewport.scrollTop).toBe(60);

    // 越界：只落地剩余的可滚量
    expect(terminal.panBy(10_000, 10_000)).toEqual({
      deltaX: CONTENT_WIDTH - CONTAINER_WIDTH - 120,
      deltaY: CONTENT_HEIGHT - CONTAINER_HEIGHT - 60,
    });
    expect(terminal.panBy(50, 50)).toEqual({ deltaX: 0, deltaY: 0 });
    terminal.dispose();
  });

  test('平移后像素→cell 换算基于内容表面而不是容器', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    const { terminal, root, viewport, screen } = await openTerminal(bindings);

    terminal.setViewportPan(true);
    syncPanLayout(viewport, screen);
    terminal.panBy(40, 32);

    // 真实布局下内容表面随滚动偏移左/上移，容器（.xterm）不动
    root.setBoundingClientRect({
      width: CONTAINER_WIDTH,
      height: CONTAINER_HEIGHT,
      left: 0,
      top: 0,
    });
    screen.setBoundingClientRect({
      width: CONTENT_WIDTH,
      height: CONTENT_HEIGHT,
      left: -viewport.scrollLeft,
      top: -viewport.scrollTop,
    });

    bindings.setTerminalMode(1, 1000, true);
    terminal.clearSelection();
    bindings.mouseEventCalls.length = 0;
    expect(terminal.sendTouchMouseEvent({ action: 'press', clientX: 50, clientY: 48 })).toBeTrue();

    const call = bindings.mouseEventCalls.at(-1);
    // 用容器 rect 会得到 (50,48)，用内容表面 rect 才是 (90,80)
    expect(call.x).toBe(90);
    expect(call.y).toBe(80);
    expect(Math.floor(call.x / call.cellWidth)).toBe(10);
    expect(Math.floor(call.y / call.cellHeight)).toBe(5);
    expect(call.screenWidth).toBe(CONTENT_WIDTH);
    expect(call.screenHeight).toBe(CONTENT_HEIGHT);
    terminal.dispose();
  });

  test('关闭平移会归零滚动偏移并恢复裁剪语义', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    const { terminal, viewport, screen } = await openTerminal(bindings);

    terminal.setViewportPan(true);
    syncPanLayout(viewport, screen);
    terminal.panBy(100, 50);
    expect(viewport.scrollLeft).toBe(100);

    terminal.setViewportPan(false);

    expect(viewport.style.overflow).toBe('hidden');
    expect(viewport.dataset.panViewport).toBe('');
    expect(viewport.scrollLeft).toBe(0);
    expect(viewport.scrollTop).toBe(0);
    expect(screen.style.width).toBe('100%');
    expect(screen.style.height).toBe('100%');
    expect(terminal.panMetrics()).toBeNull();
    terminal.dispose();
  });

  test('横向滚轮平移 X，纵向滚轮仍走 scrollback', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    let viewportOffset = 10;
    bindings.readScrollbar = () => ({ total: 48, offset: viewportOffset, len: 24 });
    bindings.scrollViewportDelta = (_terminal: number, amount: number) => {
      bindings.scrollDeltaCalls.push(amount);
      viewportOffset = Math.max(0, Math.min(24, viewportOffset + amount));
    };
    const { terminal, root, viewport, screen } = await openTerminal(bindings);

    terminal.setViewportPan(true);
    syncPanLayout(viewport, screen);

    expect(
      terminal.handleViewportGesture({
        source: 'wheel',
        deltaX: 60,
        deltaY: 0,
        deltaMode: 0,
        clientX: 10,
        clientY: 10,
      })
    ).toBeTrue();
    expect(viewport.scrollLeft).toBe(60);
    expect(bindings.scrollDeltaCalls.length).toBe(0);

    // Shift+纵向滚轮同样平移 X（浏览器不换轴时的形态）
    expect(
      terminal.handleViewportGesture({
        source: 'wheel',
        deltaX: 0,
        deltaY: 40,
        deltaMode: 0,
        clientX: 10,
        clientY: 10,
        shiftKey: true,
      })
    ).toBeTrue();
    expect(viewport.scrollLeft).toBe(100);
    expect(bindings.scrollDeltaCalls.length).toBe(0);

    // 裸纵向滚轮：仍是本地 scrollback，一格都不平移
    expect(
      terminal.handleViewportGesture({
        source: 'wheel',
        deltaX: 0,
        deltaY: 64,
        deltaMode: 0,
        clientX: 10,
        clientY: 10,
      })
    ).toBeTrue();
    expect(viewport.scrollTop).toBe(0);
    expect(bindings.scrollDeltaCalls.length).toBeGreaterThan(0);
    expect(root).toBeDefined();
    terminal.dispose();
  });

  test('上报模式下横向滚轮仍编码成鼠标按钮，不被平移截胡', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    const { terminal, viewport, screen } = await openTerminal(bindings);

    terminal.setViewportPan(true);
    syncPanLayout(viewport, screen);
    screen.setBoundingClientRect({
      width: CONTENT_WIDTH,
      height: CONTENT_HEIGHT,
      left: 0,
      top: 0,
    });
    bindings.setTerminalMode(1, 1000, true);
    bindings.mouseEventCalls.length = 0;

    expect(
      terminal.handleViewportGesture({
        source: 'wheel',
        deltaX: 60,
        deltaY: 0,
        deltaMode: 0,
        clientX: 10,
        clientY: 10,
      })
    ).toBeTrue();

    expect(viewport.scrollLeft).toBe(0);
    expect(bindings.mouseEventCalls.length).toBeGreaterThan(0);
    terminal.dispose();
  });

  test('平移模式下触控板斜向纵滑不截胡为横向平移，正常滚 scrollback', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    let viewportOffset = 10;
    bindings.readScrollbar = () => ({ total: 48, offset: viewportOffset, len: 24 });
    bindings.scrollViewportDelta = (_terminal: number, amount: number) => {
      bindings.scrollDeltaCalls.push(amount);
      viewportOffset = Math.max(0, Math.min(24, viewportOffset + amount));
    };
    const { terminal, viewport, screen } = await openTerminal(bindings);

    terminal.setViewportPan(true);
    syncPanLayout(viewport, screen);

    expect(
      terminal.handleViewportGesture({
        source: 'wheel',
        deltaX: 3,
        deltaY: 20,
        deltaMode: 0,
        clientX: 10,
        clientY: 10,
      })
    ).toBeTrue();
    expect(viewport.scrollLeft).toBe(0);
    expect(bindings.scrollDeltaCalls).toEqual([1]);
    terminal.dispose();
  });

  test('上报模式下触控板亚格滚轮调用 preventDefault 防双滚，跨格后仅上报主轴按钮', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    const { terminal, root, viewport, screen } = await openTerminal(bindings);

    terminal.setViewportPan(true);
    syncPanLayout(viewport, screen);
    screen.setBoundingClientRect({
      width: CONTENT_WIDTH,
      height: CONTENT_HEIGHT,
      left: 0,
      top: 0,
    });
    bindings.setTerminalMode(1, 1000, true);
    bindings.setTerminalMode(1, 1006, true);
    bindings.mouseEventCalls.length = 0;

    const first = new FakeWheelEvent('wheel', {
      deltaX: 3,
      deltaY: 6,
      clientX: 20,
      clientY: 20,
    }) as unknown as FakeEvent;
    const second = new FakeWheelEvent('wheel', {
      deltaX: 3,
      deltaY: 6,
      clientX: 20,
      clientY: 20,
    }) as unknown as FakeEvent;
    const third = new FakeWheelEvent('wheel', {
      deltaX: 3,
      deltaY: 6,
      clientX: 20,
      clientY: 20,
    }) as unknown as FakeEvent;

    root.dispatchEvent(first);
    root.dispatchEvent(second);
    expect(first.defaultPrevented).toBeTrue();
    expect(second.defaultPrevented).toBeTrue();
    expect(bindings.mouseEventCalls.length).toBe(0);

    root.dispatchEvent(third);
    expect(third.defaultPrevented).toBeTrue();
    expect(bindings.mouseEventCalls.map((call) => call.button)).toEqual([5]);
    expect(viewport.scrollLeft).toBe(0);
    terminal.dispose();
  });

  test('普通 scrollback 亚格触控板滚轮：可滚时 preventDefault，贴边时不拦截', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    let viewportOffset = 10;
    bindings.readScrollbar = () => ({ total: 48, offset: viewportOffset, len: 24 });
    bindings.scrollViewportDelta = (_terminal: number, amount: number) => {
      bindings.scrollDeltaCalls.push(amount);
      viewportOffset = Math.max(0, Math.min(24, viewportOffset + amount));
    };
    const { terminal, root } = await openTerminal(bindings);

    const midEvent = new FakeWheelEvent('wheel', { deltaY: -6 }) as unknown as FakeEvent;
    root.dispatchEvent(midEvent);
    expect(midEvent.defaultPrevented).toBeTrue();
    expect(bindings.scrollDeltaCalls).toEqual([]);

    viewportOffset = 0;
    const edgeEvent = new FakeWheelEvent('wheel', { deltaY: -6 }) as unknown as FakeEvent;
    root.dispatchEvent(edgeEvent);
    expect(edgeEvent.defaultPrevented).toBeFalse();
    terminal.dispose();
  });

  test('平移模式下 resize 后画布 CSS 不再带 inset/right/bottom（左锚，避免左列被裁）', async () => {
    dom = installCanvasDom();
    const bindings = createFakeBindings();
    const { terminal, screen } = await openTerminal(bindings);

    terminal.setViewportPan(true);
    terminal.resize(120, 40);
    await (dom as FakeDom).flushAnimationFrames();

    const mainCanvas = findCanvasByLayer(screen, 'main');
    expect(mainCanvas).toBeTruthy();
    expect(mainCanvas?.style.left).toBe('0');
    expect(mainCanvas?.style.top).toBe('0');
    expect(mainCanvas?.style.inset).toBe('');
    expect(mainCanvas?.style.right).toBe('');
    expect(mainCanvas?.style.bottom).toBe('');
    expect(mainCanvas?.style.width.endsWith('px')).toBeTrue();
    expect(Number.parseFloat(mainCanvas?.style.width ?? '0')).toBeGreaterThan(0);
    terminal.dispose();
  });
});
