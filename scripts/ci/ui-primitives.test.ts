import { describe, expect, test } from 'bun:test';
import { scanUiPrimitives } from './ui-primitives';

const messages = (jsx: string): string[] =>
  scanUiPrimitives('apps/fe/src/x.tsx', `const a = ${jsx};`).map((hit) => hit.message);

describe('ui-primitives gate', () => {
  test('flags native controls and portals', () => {
    expect(messages('<select />')).toHaveLength(1);
    expect(messages('<textarea />')).toHaveLength(1);
    expect(messages('<button type="button">x</button>')).toHaveLength(1);
    expect(messages('<input type="radio" />')).toHaveLength(1);
    expect(messages('createPortal(<div />, document.body)')).toHaveLength(1);
  });

  test('allows file inputs and shared controls', () => {
    expect(messages('<input type="file" hidden />')).toEqual([]);
    expect(messages('<Button size="sm" className="w-full">x</Button>')).toEqual([]);
    expect(messages('<Input className="max-h-10 font-mono" />')).toEqual([]);
  });

  test('flags fixed heights on sized controls, including inside cn()', () => {
    expect(messages('<Input className="h-9" onChange={(e) => set(e)} />')).toHaveLength(1);
    expect(messages("<Button className={cn('w-full', wide && 'min-h-10')} />")).toHaveLength(1);
    expect(messages('<Button className="sm:h-9 pointer-coarse:h-10" />')).toHaveLength(1);
    expect(messages('<div className="h-9" />')).toEqual([]);
  });

  test('flags numeric layers from 40 upwards, with or without variants', () => {
    expect(messages('<div className="fixed z-50" />')).toHaveLength(1);
    expect(messages('<div className="md:z-[60]" />')).toHaveLength(1);
    expect(messages('<div className="z-10 z-overlay" />')).toEqual([]);
  });

  test('reports the line of the element', () => {
    expect(scanUiPrimitives('a.tsx', 'const a = (\n  <select />\n);')[0]?.line).toBe(2);
  });
});
