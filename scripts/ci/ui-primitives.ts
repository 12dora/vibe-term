// 界面控件门禁：业务代码一律使用 @vibeterm/ui 的共享控件，不再手写原生控件、浮层与层级。
// 规则与替代件见 docs/development/ui-components.md。`bun run lint` 调用。

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

export type UiPrimitiveHit = { path: string; line: number; message: string };

const NATIVE_CONTROLS: Record<string, string> = {
  select: 'Select（@vibeterm/ui/select）',
  textarea: 'Textarea（@vibeterm/ui/textarea）',
  dialog: 'Dialog（@vibeterm/ui/dialog）',
};

const NATIVE_INPUT_TYPES: Record<string, string> = {
  radio: 'RadioGroup（@vibeterm/ui/radio-group）',
  checkbox: 'Checkbox（@vibeterm/ui/checkbox）',
  range: 'Slider（@vibeterm/ui/slider）',
};

const SIZED_CONTROLS = new Set(['Button', 'Input', 'SelectTrigger']);
const FIXED_HEIGHT = /(?:^|[\s:])(?:min-)?h-(?:8|9|10)(?=\s|$)/;
const RAW_LAYER = /(?:^|[\s:])z-(?:[4-9]\d|\d{3,}|\[\d+\])(?=\s|$)/;

/** 列表 / 树的整行按钮与 dnd-kit 手柄不是控件，允许原生 <button>。新增条目前先确认不能用 Button。 */
export const ROW_BUTTON_FILES: ReadonlySet<string> = new Set([
  'apps/fe/src/components/page-layouts/components/agent-session-row.tsx',
  'apps/fe/src/components/page-layouts/components/sidebar-node-header.tsx',
  'apps/fe/src/pages/devices/transfer/entry-list.tsx',
  'packages/panels/src/device-folders/draggable-item.tsx',
  'packages/panels/src/device-folders/folder-section.tsx',
  'packages/panels/src/device-management/device-grid.tsx',
  'packages/panels/src/device-tree/device-row-header.tsx',
  'packages/panels/src/device-tree/device-tree-row-shell.tsx',
  'packages/panels/src/device-tree/pane-row-content.tsx',
  'packages/panels/src/device-tree/stale-topology-list.tsx',
  'packages/panels/src/device-tree/window-row-header.tsx',
  'packages/panels/src/files/directory-node-view.tsx',
  'packages/panels/src/files/files-node-roots.tsx',
  'packages/panels/src/files/files-node-section.tsx',
  'packages/panels/src/settings/directory-picker-modal.tsx',
  'packages/panels/src/settings/shortcut-list.tsx',
]);

function attribute(
  node: ts.JsxOpeningLikeElement,
  name: string
): ts.JsxAttribute['initializer'] | undefined {
  for (const property of node.attributes.properties) {
    if (ts.isJsxAttribute(property) && property.name.getText() === name)
      return property.initializer;
  }
  return undefined;
}

/** 属性里出现的全部字符串字面量（含 cn(...) 与三元表达式里的）。 */
function literals(node: ts.Node | undefined): string[] {
  if (!node) return [];
  if (ts.isStringLiteralLike(node)) return [node.text];
  const found: string[] = [];
  node.forEachChild((child) => {
    found.push(...literals(child));
  });
  return found;
}

function elementMessages(node: ts.JsxOpeningLikeElement, path: string): string[] {
  const tag = node.tagName.getText();
  const native = NATIVE_CONTROLS[tag];
  if (native) return [`<${tag}> 改用 ${native}`];
  if (tag === 'button' && !ROW_BUTTON_FILES.has(path)) {
    return ['<button> 改用 Button（@vibeterm/ui/button）'];
  }
  if (tag === 'input') {
    return literals(attribute(node, 'type'))
      .filter((type) => type in NATIVE_INPUT_TYPES)
      .map((type) => `<input type="${type}"> 改用 ${NATIVE_INPUT_TYPES[type]}`);
  }
  if (
    SIZED_CONTROLS.has(tag) &&
    literals(attribute(node, 'className')).some((v) => FIXED_HEIGHT.test(v))
  ) {
    return [`<${tag}> 不写固定高度，用 size 选择尺寸`];
  }
  return [];
}

export function scanUiPrimitives(path: string, text: string): UiPrimitiveHit[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const hits: UiPrimitiveHit[] = [];
  const report = (node: ts.Node, message: string): void => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart());
    hits.push({ path, line: line + 1, message });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      for (const message of elementMessages(node, path)) report(node, message);
    } else if (ts.isCallExpression(node) && /(^|\.)createPortal$/.test(node.expression.getText())) {
      report(node, 'createPortal 改用 Popover / Dialog（@vibeterm/ui）');
    } else if (ts.isStringLiteralLike(node) && RAW_LAYER.test(node.text)) {
      report(node, '层级用 z-floating / z-overlay，不写数字');
    }
    node.forEachChild(visit);
  };
  visit(source);
  return hits;
}

const SCANNED = /^(apps\/fe\/src|packages\/(panels|terminal-ui)\/src)\/.*\.tsx$/;
const TEST_FILE = /\.(test|spec|bench)\.tsx$|test-harness\.tsx$/;

function main(): void {
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
    .split('\n')
    .filter((path) => SCANNED.test(path) && !TEST_FILE.test(path));
  const hits = files.flatMap((path) => {
    try {
      return scanUiPrimitives(path, readFileSync(path, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  });
  if (hits.length === 0) {
    console.log(`ui-primitives: ok (${files.length} files)`);
    return;
  }
  for (const hit of hits) console.error(`${hit.path}:${hit.line} ${hit.message}`);
  console.error(`ui-primitives: ${hits.length} 处`);
  process.exit(1);
}

if (import.meta.main) main();
