import { NoColorSpace, SRGBColorSpace, Texture, type Wrapping } from 'three';

export type ModelImage = {
  data: ArrayBuffer;
  mime: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
};

export const embeddedModelImage = Symbol('embedded model image');
export const modelTextureSlots = [
  'map',
  'emissiveMap',
  'normalMap',
  'roughnessMap',
  'metalnessMap',
  'aoMap',
] as const;
type TextureSlot = (typeof modelTextureSlots)[number];
export type ModelTexture = {
  image: string;
  wrapS: Wrapping;
  wrapT: Wrapping;
  channel: number;
  repeat: [number, number];
  offset: [number, number];
  rotation: number;
  colorSpace: string;
};
export type ModelTextureMaps = Partial<Record<TextureSlot, ModelTexture>>;

function jpegSize(view: DataView): [number, number] | undefined {
  let offset = 2;
  while (offset + 4 <= view.byteLength && view.getUint8(offset) === 0xff) {
    while (offset + 4 <= view.byteLength && view.getUint8(offset) === 0xff) offset++;
    if (offset + 3 > view.byteLength) return;
    const marker = view.getUint8(offset++);
    if (marker === 0xda || marker === 0xd9) return;
    const length = view.getUint16(offset);
    if (length < 2 || offset + length > view.byteLength) return;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && length >= 8)
      return [view.getUint16(offset + 5), view.getUint16(offset + 3)];
    offset += length;
  }
}

export function readModelImage(data: ArrayBuffer): ModelImage | undefined {
  const view = new DataView(data);
  let mime: ModelImage['mime'];
  let size: [number, number] | undefined;
  if (
    view.byteLength >= 24 &&
    view.getUint32(0) === 0x89504e47 &&
    view.getUint32(4) === 0x0d0a1a0a &&
    view.getUint32(12) === 0x49484452
  ) {
    mime = 'image/png';
    size = [view.getUint32(16), view.getUint32(20)];
  } else if (view.byteLength >= 4 && view.getUint16(0) === 0xffd8) {
    mime = 'image/jpeg';
    size = jpegSize(view);
  } else return;
  if (!size) return;
  const [width, height] = size;
  if (width < 1 || height < 1 || width > 8192 || height > 8192) return;
  return { data, mime, width, height };
}

export function serializeModelTexture(texture: Texture | null, slot: TextureSlot) {
  const image = Reflect.get(texture?.userData ?? {}, embeddedModelImage) as string | undefined;
  if (!texture || !image) return;
  const colorSpace =
    slot === 'map' || slot === 'emissiveMap'
      ? texture.userData.rawColor
        ? NoColorSpace
        : SRGBColorSpace
      : NoColorSpace;
  return {
    image,
    wrapS: texture.wrapS,
    wrapT: texture.wrapT,
    channel: texture.channel,
    repeat: texture.repeat.toArray(),
    offset: texture.offset.toArray(),
    rotation: texture.rotation,
    colorSpace,
  } satisfies ModelTexture;
}

export function restoreModelTexture(binding: ModelTexture, image: ImageBitmap) {
  const texture = new Texture(image);
  texture.colorSpace = binding.colorSpace;
  texture.wrapS = binding.wrapS;
  texture.wrapT = binding.wrapT;
  texture.channel = binding.channel;
  texture.repeat.fromArray(binding.repeat);
  texture.offset.fromArray(binding.offset);
  texture.rotation = binding.rotation;
  texture.flipY = false; // ImageBitmap is flipped during decoding.
  texture.needsUpdate = true;
  return texture;
}
