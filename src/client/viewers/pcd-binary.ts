export function hasPcdBinaryPayload(bytes: ArrayBuffer, endOfPoints: number) {
  // Some writers leave zero padding after the declared point records.
  return (
    endOfPoints <= bytes.byteLength &&
    new Uint8Array(bytes, endOfPoints).every((byte) => byte === 0)
  );
}
