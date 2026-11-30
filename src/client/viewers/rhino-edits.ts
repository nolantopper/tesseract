import initRhino from 'three/addons/libs/rhino3dm/rhino3dm.module.js';
import type { RhinoRenameAction } from '../rhino-format-actions';

export async function renameRhinoObjectBytes(
  data: ArrayBuffer,
  wasm: ArrayBuffer,
  { objectId, name }: RhinoRenameAction,
) {
  const rhino = await initRhino({ wasmBinary: wasm });
  const document = rhino.File3dm.fromByteArray(new Uint8Array(data));
  if (!document) throw new Error('Unable to open Rhino model.');
  const id = objectId.toLowerCase();
  try {
    const objects = document.objects();
    try {
      const item = objects.findId(id);
      if (!item) throw new Error('The Rhino object was not found.');
      try {
        const attributes = item.attributes();
        try {
          attributes.name = name;
          if (attributes.name !== name) throw new Error('The Rhino object name is invalid.');
        } finally {
          attributes.delete();
        }
      } finally {
        item.delete();
      }
    } finally {
      objects.delete();
    }

    const options = new rhino.File3dmWriteOptions();
    try {
      const originalVersion: number = document.archiveVersion;
      options.version = originalVersion >= 10 ? originalVersion / 10 : originalVersion;
      options.saveUserData = true;
      const output = document.toByteArrayOptions(options);
      if (!(output instanceof Uint8Array) || !output.byteLength)
        throw new Error('Unable to save Rhino model in its original format.');
      const bytes = Uint8Array.from(output).buffer;
      if (Number(new TextDecoder().decode(new Uint8Array(bytes, 24, 8)).trim()) !== originalVersion)
        throw new Error('The Rhino file’s version cannot be preserved.');
      return bytes;
    } finally {
      options.delete();
    }
  } finally {
    document.delete();
  }
}
