export function toggleSelection(
  selected: Set<string>,
  orderedIds: string[],
  id: string,
  shiftKey: boolean,
  anchorId: string | null,
): { next: Set<string>; anchor: string } {
  const next = new Set(selected);
  if (shiftKey && anchorId) {
    const start = orderedIds.indexOf(anchorId);
    const end = orderedIds.indexOf(id);
    if (start !== -1 && end !== -1) {
      const [lo, hi] = start <= end ? [start, end] : [end, start];
      for (let i = lo; i <= hi; i++) next.add(orderedIds[i]);
      return { next, anchor: id };
    }
  }
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return { next, anchor: id };
}
