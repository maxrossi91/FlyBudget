import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { toggleSelection } from './selection';

describe('toggleSelection', () => {
  const ids = ['a', 'b', 'c', 'd', 'e'];

  it('toggles individual items on and off', () => {
    const r1 = toggleSelection(new Set(), ids, 'b', false, null);
    expect([...r1.next]).toEqual(['b']);
    expect(r1.anchor).toBe('b');

    const r2 = toggleSelection(r1.next, ids, 'b', false, r1.anchor);
    expect([...r2.next]).toEqual([]);
  });

  it('selects an inclusive range on shift-click in either direction', () => {
    const r1 = toggleSelection(new Set(['b']), ids, 'd', true, 'b');
    expect([...r1.next]).toEqual(['b', 'c', 'd']);

    const r2 = toggleSelection(new Set(['d']), ids, 'a', true, 'd');
    expect([...r2.next]).toEqual(['d', 'a', 'b', 'c']);
  });

  it('always keeps selected IDs as a subset of orderedIds (property-based)', () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.integer({ min: 0, max: 4 }), fc.boolean()), { maxLength: 10 }),
        (ops) => {
          let selected = new Set<string>();
          let anchor: string | null = null;
          for (const [idx, shift] of ops) {
            const res = toggleSelection(selected, ids, ids[idx], shift, anchor);
            selected = res.next;
            anchor = res.anchor;
            for (const s of selected) expect(ids).toContain(s);
          }
        },
      ),
      { numRuns: 50 },
    );
  });
});
