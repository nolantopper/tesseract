export function revealTableSelection(viewport: HTMLDivElement | null) {
  const row = viewport?.querySelector('tr[data-selected]');
  if (!viewport || !row) return;
  const bounds = viewport.getBoundingClientRect();
  const target = row.getBoundingClientRect();
  const top = bounds.top + (viewport.querySelector('thead')?.getBoundingClientRect().height ?? 0);
  if (target.top < top) viewport.scrollTop += target.top - top;
  else if (target.bottom > bounds.bottom) viewport.scrollTop += target.bottom - bounds.bottom;
  const cell = row.querySelector('td[data-selected]')?.getBoundingClientRect();
  if (cell && cell.left < bounds.left) viewport.scrollLeft += cell.left - bounds.left;
  else if (cell && cell.right > bounds.right) viewport.scrollLeft += cell.right - bounds.right;
}
