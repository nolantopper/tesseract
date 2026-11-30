import { z } from 'zod';

const alias = z
  .string()
  .max(80)
  .regex(/^[A-Za-z][A-Za-z0-9_.-]*$/);
const index = z.int().nonnegative();
const node = z.union([index, alias]);
const component = z.number().refine((value) => Number.isFinite(Math.fround(value)));
const vector = z.tuple([component, component, component]);
const name = z.string().trim().min(1).max(512);
const unit = z.number().min(0).max(1);

export const gltfSceneEdit = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('translate'), node, offset: vector }),
  z.strictObject({ kind: z.literal('rotate'), node, degrees: vector }),
  z.strictObject({ kind: z.literal('scale'), node, factor: vector }),
  z.strictObject({ kind: z.literal('rename'), node, name }),
  z.strictObject({ kind: z.literal('duplicate'), node, as: alias, name: name.optional() }),
  z.strictObject({ kind: z.literal('set_visibility'), node, visible: z.boolean() }),
  z.strictObject({
    kind: z.literal('set_color'),
    node,
    color: z.string().regex(/^#[\da-f]{6}$/i),
    primitive: index.optional(),
  }),
  z.strictObject({
    kind: z.literal('set_material'),
    node,
    primitive: index.optional(),
    metallic: unit.optional(),
    roughness: unit.optional(),
    opacity: unit.optional(),
  }),
]);

export const gltfSceneEdits = z.array(gltfSceneEdit).min(1).max(64);
export type GltfSceneEdit = z.infer<typeof gltfSceneEdit>;
export type GltfNodeRef = z.infer<typeof node>;
