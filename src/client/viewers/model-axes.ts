import { Quaternion, Vector3, type PerspectiveCamera } from 'three';
import type { ModelAxesPlacement } from '../../shared/view';

const axes = [
  { label: 'X', direction: new Vector3(1, 0, 0), color: '#e34c59' },
  { label: 'Y', direction: new Vector3(0, 1, 0), color: '#29985b' },
  { label: 'Z', direction: new Vector3(0, 0, 1), color: '#4d80eb' },
];
const labelHalfWidth = 8.5;
const labelHalfHeight = 8;

export function axesLocation(placement: Exclude<ModelAxesPlacement, 'off'>) {
  return placement === 'origin'
    ? 'at the origin'
    : `in the ${placement === 'corner' ? 'top-right' : placement} corner`;
}

export function createModelAxes(viewport: HTMLCanvasElement) {
  let overlay: HTMLCanvasElement | undefined;
  let context: CanvasRenderingContext2D | null = null;
  const inverse = new Quaternion();
  const projected = new Vector3();
  const origin = new Vector3();

  function clear() {
    overlay?.remove();
    overlay = undefined;
    context = null;
  }

  function draw(placement: ModelAxesPlacement, camera: PerspectiveCamera, radius: number) {
    if (placement === 'off') {
      clear();
      return;
    }
    const { clientWidth: width, clientHeight: height } = viewport;
    if (!width || !height) return;
    if (!overlay) {
      overlay = document.createElement('canvas');
      overlay.className = 'model-axes';
      overlay.setAttribute('role', 'img');
      context = overlay.getContext('2d');
      viewport.after(overlay);
    }
    if (!context) return;
    overlay.setAttribute('aria-label', `Model axes ${axesLocation(placement)}`);
    if (overlay.width !== viewport.width) overlay.width = viewport.width;
    if (overlay.height !== viewport.height) overlay.height = viewport.height;

    const ink = context;
    ink.setTransform(overlay.width / width, 0, 0, overlay.height / height, 0, 0);
    ink.clearRect(0, 0, width, height);
    const screenX = (x: number) => ((x + 1) * width) / 2;
    const screenY = (y: number) => ((1 - y) * height) / 2;
    const visibleDepth = (point: Vector3) => Math.abs(point.z) <= 1;
    origin.set(0, 0, 0).project(camera);
    if (placement === 'origin' && !visibleDepth(origin)) return;
    let x = screenX(origin.x);
    let y = screenY(origin.y);

    const theme = getComputedStyle(viewport);
    const labelBackground = getComputedStyle(overlay).color;
    ink.font = `500 12px ${theme.fontFamily}`;
    ink.textAlign = 'center';
    ink.textBaseline = 'middle';
    ink.lineCap = 'round';
    ink.lineWidth = 2;
    inverse.copy(camera.quaternion).invert();

    const rays = [];
    for (const { label, direction, color } of axes) {
      let dx: number;
      let dy: number;
      if (placement !== 'origin') {
        projected.copy(direction).applyQuaternion(inverse);
        dx = projected.x * 28;
        dy = -projected.y * 28;
      } else {
        projected
          .copy(direction)
          .multiplyScalar(radius * 0.48)
          .project(camera);
        if (!visibleDepth(projected)) continue;
        dx = screenX(projected.x) - x;
        dy = screenY(projected.y) - y;
      }
      if (Number.isFinite(Math.hypot(dx, dy))) rays.push({ label, color, dx, dy });
    }

    // Keep origin axes readable at every zoom without changing their projected directions.
    const scale = 56 / Math.max(56, ...rays.map(({ dx, dy }) => Math.hypot(dx, dy)));
    const marks = rays.map(({ label, color, dx, dy }) => {
      dx *= scale;
      dy *= scale;
      const length = Math.hypot(dx, dy);
      const headOn = length < 3;
      return {
        label,
        color,
        dx,
        dy,
        headOn,
        labelX: dx + (headOn ? -10 : (13 * dx) / length),
        labelY: dy + (headOn ? 10 : (13 * dy) / length),
      };
    });
    if (placement !== 'origin') {
      const inset = parseFloat(theme.getPropertyValue('--preview-control-inset'));
      const left = placement.endsWith('left');
      const bottom = placement.startsWith('bottom');
      // Measure the marks towards the two chosen edges, including head-on dots and labels.
      const horizontal = left ? -1 : 1;
      const vertical = bottom ? 1 : -1;
      const extentX = Math.max(
        1,
        ...marks.map(({ labelX, dx, headOn }) =>
          Math.max(horizontal * labelX + labelHalfWidth, horizontal * dx + (headOn ? 2.5 : 1)),
        ),
      );
      const extentY = Math.max(
        1,
        ...marks.map(({ labelY, dy, headOn }) =>
          Math.max(vertical * labelY + labelHalfHeight, vertical * dy + (headOn ? 2.5 : 1)),
        ),
      );
      x = left ? inset + extentX : width - inset - extentX;
      y = bottom ? height - inset - extentY : inset + extentY;
      if (placement === 'bottom-right') {
        const toolbar = viewport.closest('.viewport')?.querySelector(':scope > .preview-actions');
        if (toolbar) {
          const bounds = viewport.getBoundingClientRect();
          const actions = toolbar.getBoundingClientRect();
          // Nested previews may end above or to the left of the main toolbar.
          if (
            actions.left < bounds.right - inset &&
            actions.bottom >= bounds.bottom - inset &&
            actions.top > bounds.top
          )
            y = Math.min(y, actions.top - bounds.top - 8 - extentY);
        }
      }
    }

    for (const { color, dx, dy, headOn } of marks) {
      const endX = x + dx;
      const endY = y + dy;
      ink.beginPath();
      if (headOn) {
        ink.arc(endX, endY, 2.5, 0, 2 * Math.PI);
        ink.fillStyle = color;
        ink.fill();
      } else {
        ink.moveTo(x, y);
        ink.lineTo(endX, endY);
        ink.strokeStyle = color;
        ink.stroke();
      }
    }
    for (const { label, labelX, labelY } of marks) {
      const textX = x + labelX;
      const textY = y + labelY;
      ink.beginPath();
      ink.roundRect(
        textX - labelHalfWidth,
        textY - labelHalfHeight,
        2 * labelHalfWidth,
        2 * labelHalfHeight,
        5,
      );
      ink.fillStyle = labelBackground;
      ink.fill();
      ink.fillStyle = theme.color;
      ink.fillText(label, textX, textY);
    }
  }

  return { draw, clear, canvas: () => overlay };
}
