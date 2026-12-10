declare module 'three/examples/jsm/loaders/usd/USDAParser.js' {
  export class USDAParser {
    parseData(text: string): {
      specsByPath: Record<string, { specType: number; fields: Record<string, any> }>;
    };
    _stripBlockComments(text: string): string;
    _collapseTripleQuotedStrings(text: string): string;
    parseText(text: string): Record<string, any>;
  }
}
declare module 'three/examples/jsm/loaders/usd/USDCParser.js' {
  export class USDCParser {
    paths: string[];
    tokens: string[];
    _buildPathsFromCompressed(indices: Int32Array, tokens: Int32Array, jumps: Int32Array): void;
    _readInlinedValue(rep: { typeEnum: number; getInlinedValue(): number }): unknown;
    _readArrayValue(rep: { payload: number }): unknown;
    parseData(data: ArrayBuffer): {
      specsByPath: Record<string, { specType: number; fields: Record<string, any> }>;
    };
  }
}
declare module 'three/examples/jsm/loaders/usd/USDComposer.js' {
  import type { Group, Mesh, MeshStandardMaterial, Object3D, Texture, Wrapping } from 'three';
  export class USDComposer {
    assets: Record<string, any>;
    externalVariantSelections: Record<string, string>;
    specsByPath: Record<string, { specType: number; fields: Record<string, any> }>;
    applyTransform(obj: Object3D, fields: Record<string, any>, attrs?: Record<string, any>): void;
    _getAttributes(path: string): Record<string, any>;
    _applyPreviewSurface(material: MeshStandardMaterial, path: string): void;
    _applyOpenPBRSurface(material: MeshStandardMaterial, path: string): void;
    _buildHierarchy(parent: Object3D, path: string): void;
    _findSingleMesh(group: Group): Mesh | null;
    _loadTexture(
      path: string,
      attrs: Record<string, unknown> | null,
      transform: Record<string, unknown> | null,
    ): Texture | null;
    _getWrapMode(wrap: unknown): Wrapping;
    _applyTextureTransforms(texture: Texture, attrs: Record<string, unknown> | null): void;
    _resolveReference(reference: string, variants?: Record<string, string>): Group | null;
    compose(
      data: { specsByPath: Record<string, { specType: number; fields: Record<string, any> }> },
      assets?: Record<string, unknown>,
      variants?: Record<string, string>,
      basePath?: string,
    ): Group;
  }
}
