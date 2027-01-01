import { zoomLevel } from '../features/studio/studioGraphModel.js';
export function canvasControls(root: HTMLElement, signal: AbortSignal) {
  let zoom = 1,
    x = 0,
    y = 0;
  let drag: { x: number; y: number; id: number } | undefined;
  const board = () => root.querySelector<HTMLElement>('.canvas-board');
  const draw = () => drawCanvas(root, board(), x, y, zoom);
  function fit(reset = false) {
    const b = board(),
      flow = b?.querySelector<HTMLElement>('.node-flow');
    if (!b || !flow?.offsetWidth) return;
    zoom = reset ? 1 : fitScale(b, flow);
    x = (b.clientWidth - flow.offsetWidth * zoom) / 2;
    y = (b.clientHeight - flow.offsetHeight * zoom) / 2;
    draw();
  }
  function scale(
    factor: number,
    px = Number(board()?.clientWidth) / 2,
    py = Number(board()?.clientHeight) / 2,
  ) {
    const next = zoomLevel(zoom * factor);
    x = px - ((px - x) * next) / zoom;
    y = py - ((py - y) * next) / zoom;
    zoom = next;
    draw();
  }
  root.addEventListener(
    'wheel',
    (e) => {
      const b = board();
      if (!b?.contains(e.target as Node)) return;
      e.preventDefault();
      const r = b.getBoundingClientRect();
      scale(e.deltaY < 0 ? 1.1 : 1 / 1.1, e.clientX - r.left, e.clientY - r.top);
    },
    { passive: false, signal },
  );
  root.addEventListener(
    'pointerdown',
    (e) => {
      const b = board(),
        target = e.target as Element;
      if (!b?.contains(target) || target.closest('button')) return;
      drag = { x: e.clientX - x, y: e.clientY - y, id: e.pointerId };
      b.setPointerCapture(e.pointerId);
    },
    { signal },
  );
  root.addEventListener(
    'pointermove',
    (e) => {
      if (drag?.id !== e.pointerId) return;
      x = e.clientX - drag.x;
      y = e.clientY - drag.y;
      draw();
    },
    { signal },
  );
  root.addEventListener(
    'lostpointercapture',
    () => {
      drag = undefined;
    },
    { signal },
  );
  root.addEventListener(
    'keydown',
    (e) => {
      if (e.target !== board() || !e.key.startsWith('Arrow')) return;
      e.preventDefault();
      x += e.key === 'ArrowLeft' ? 32 : e.key === 'ArrowRight' ? -32 : 0;
      y += e.key === 'ArrowUp' ? 32 : e.key === 'ArrowDown' ? -32 : 0;
      draw();
    },
    { signal },
  );
  bindViewport(root, signal, fit);
  return {
    fit,
    draw,
    scale,
    snapshot: () => ({ x, y, zoom }),
    restore: (p: { x: number; y: number; zoom: number }) => {
      ({ x, y, zoom } = p);
      drag = undefined;
    },
  };
}

function bindViewport(root: HTMLElement, signal: AbortSignal, fit: (reset?: boolean) => void) {
  root.addEventListener(
    'click',
    (event) => {
      if ((event.target as Element).closest('[data-zoom-reset]')) fit(true);
    },
    { signal },
  );
  const observer = new ResizeObserver(() => {
    if (root.querySelector('.canvas-board')) fit();
  });
  observer.observe(root);
  signal.addEventListener('abort', () => observer.disconnect(), { once: true });
}

function fitScale(board: HTMLElement, flow: HTMLElement) {
  return Math.min(
    1,
    (board.clientWidth - 16) / flow.offsetWidth,
    (board.clientHeight - 8) / flow.offsetHeight,
  );
}

function drawCanvas(
  root: HTMLElement,
  board: HTMLElement | null,
  x: number,
  y: number,
  zoom: number,
) {
  const flow = board?.querySelector<HTMLElement>('.node-flow');
  if (!board || !flow) return;
  flow.style.transform = 'translate(' + x + 'px,' + y + 'px) scale(' + zoom + ')';
  board.style.backgroundPosition = x + 'px ' + y + 'px';
  const out = root.querySelector('#zoomLabel');
  if (out) out.textContent = Math.round(zoom * 100) + '%';
}
