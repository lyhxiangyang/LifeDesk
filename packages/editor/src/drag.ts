import type { EditorView } from '@milkdown/kit/prose/view';
import { Selection } from '@milkdown/kit/prose/state';
import type { EditorHost } from './types';

export function moveBlock(view: EditorView, from: number, to: number) {
  const { doc, tr } = view.state;
  if (from === to || Math.min(from, to) < 0 || Math.max(from, to) >= doc.childCount) return;
  const positions: number[] = [];
  doc.forEach((_node, pos) => positions.push(pos));
  const node = doc.child(from);
  const start = positions[from];
  const destination = positions[to];
  if (start == null || destination == null) return;
  const target = from < to ? destination + doc.child(to).nodeSize - node.nodeSize : destination;
  tr.delete(start, start + node.nodeSize).insert(target, node);
  tr.setSelection(Selection.near(tr.doc.resolve(target + (node.isLeaf ? 0 : 1))));
  view.dispatch(tr.scrollIntoView());
  view.focus();
}

// The pointer handle sits outside contenteditable. No document HTML is put
// on a drag data transfer, and no browser drop parser participates.
export function blockHandle(view: EditorView, host: EditorHost) {
  const { root } = host;
  const handle = document.createElement('button');
  handle.type = 'button';
  handle.className = 'ld-handle';
  handle.textContent = '⠿';
  handle.title = '拖动内容块，或使用 Alt + ↑ / ↓';
  handle.setAttribute('aria-label', '拖动内容块');
  handle.tabIndex = -1;
  const line = document.createElement('div');
  line.className = 'ld-drop-line';
  line.hidden = handle.hidden = true;
  root.append(handle, line);

  let current = -1;
  let dragging: { from: number; to: number; id: number; y: number } | null = null;
  let frame = 0;
  function cancel() {
    dragging = null;
    line.hidden = handle.hidden = true;
    root.classList.remove('ld-dragging');
    cancelAnimationFrame(frame);
  }

  const blocks = () => Array.from(view.dom.children).map((el) => el.getBoundingClientRect());
  const top = (y: number) => y - root.getBoundingClientRect().top + root.scrollTop;
  const hover = (event: PointerEvent) => {
    if (dragging) {
      dragging.y = event.clientY;
      return;
    }
    if (host.composing() || event.buttons || !view.editable) return cancel();
    const boxes = blocks();
    if (!boxes.length) return;
    current = boxes.findIndex((box) => box.bottom + 5 > event.clientY);
    if (current < 0) current = boxes.length - 1;
    const box = boxes[current];
    if (!box) return cancel();
    handle.style.top = top(box.top) + 'px';
    handle.style.left = box.left - root.getBoundingClientRect().left + root.scrollLeft - 28 + 'px';
    handle.hidden = false;
  };

  function paint() {
    if (!dragging || host.composing()) return cancel();
    const { y, from } = dragging;
    const bounds = root.getBoundingClientRect();
    if (y < bounds.top + 32) root.scrollTop -= 10;
    if (y > bounds.bottom - 32) root.scrollTop += 10;
    const boxes = blocks();
    let index = boxes.findIndex((box) => y < box.top + box.height / 2);
    if (index === -1) index = boxes.length;
    dragging.to = index > from ? index - 1 : index;
    const edge = boxes[index]?.top ?? boxes.at(-1)?.bottom;
    if (edge === undefined) return cancel();
    line.style.top = top(edge) + 'px';
    line.hidden = dragging.to === from;
    frame = requestAnimationFrame(paint);
  }

  handle.onpointerdown = (event) => {
    if (event.button !== 0 || current < 0 || host.composing() || !view.editable) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    dragging = { id: event.pointerId, from: current, to: current, y: event.clientY };
    root.classList.add('ld-dragging');
    paint();
  };
  handle.onpointerup = (event) => {
    if (!dragging || event.pointerId !== dragging.id) return;
    dragging.y = event.clientY;
    cancelAnimationFrame(frame);
    paint();
    const move = dragging;
    cancel();
    if (move && !host.composing() && view.editable) moveBlock(view, move.from, move.to);
  };
  handle.onlostpointercapture = cancel;
  const leave = () => {
    if (!dragging) cancel();
  };
  root.addEventListener('pointermove', hover);
  root.addEventListener('pointerleave', leave);
  root.addEventListener('compositionstart', cancel);
  root.addEventListener('keydown', cancel);
  return () => {
    cancel();
    root.removeEventListener('pointermove', hover);
    root.removeEventListener('pointerleave', leave);
    root.removeEventListener('compositionstart', cancel);
    root.removeEventListener('keydown', cancel);
    handle.remove();
    line.remove();
  };
}
