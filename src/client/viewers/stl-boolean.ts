import type { ManifoldToplevel } from 'manifold-3d';
import { readStlSolid, writeStlSolid, type Solid } from './stl-geometry-edits';
import { offsetStlSolid } from './stl-hollow';
import type { StlPoint } from './stl-mesh';

export type StlBooleanOptions = {
  operation: 'add' | 'subtract' | 'intersect';
  offset?: StlPoint;
  clearance?: number;
};

export function booleanStl(
  source: ArrayBuffer,
  operand: ArrayBuffer,
  { operation, offset = [0, 0, 0], clearance = 0 }: StlBooleanOptions,
  engine: ManifoldToplevel,
): ArrayBuffer {
  if (!offset.every((value) => Number.isFinite(Math.fround(value))))
    throw new Error('Use a finite STL operand offset in model units.');
  if (!Number.isFinite(clearance) || clearance < 0 || (clearance && operation !== 'subtract'))
    throw new Error('Use nonnegative clearance with STL subtraction.');

  const solid = readStlSolid(source, engine);
  const handles = [solid];
  const own = (value: Solid) => {
    handles.push(value);
    return value;
  };
  try {
    let other: Solid;
    try {
      other = own(readStlSolid(operand, engine));
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Unable to read the second STL.';
      throw new Error(`Second STL: ${message}`, { cause });
    }
    const tool = clearance ? own(offsetStlSolid(other, clearance, engine.Manifold).solid) : other;
    const placed = offset.some((coordinate) => coordinate !== 0)
      ? own(tool.translate(offset))
      : tool;
    const result = own(
      operation === 'add'
        ? solid.add(placed)
        : operation === 'subtract'
          ? solid.subtract(placed)
          : solid.intersect(placed),
    );
    const remaining = result.volume();
    if (
      result.status() !== 'NoError' ||
      result.isEmpty() ||
      !Number.isFinite(remaining) ||
      remaining <= 0
    )
      throw new Error('The STL Boolean operation left no valid solid geometry.');
    const original = solid.volume();
    const change = operation === 'add' ? remaining - original : original - remaining;
    if (change <= original * 1e-9)
      throw new Error(
        'The STL Boolean operation did not change the solid. Check operand placement.',
      );
    return writeStlSolid(result);
  } finally {
    for (const handle of handles.reverse()) handle.delete();
  }
}
