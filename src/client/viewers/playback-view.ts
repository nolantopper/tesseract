import type { PlaybackAction } from '../../shared/view';

export function recordingTimestamp(value: NonNullable<PlaybackAction['seek']>, start: bigint) {
  return typeof value === 'string' ? BigInt(value) : start + BigInt(Math.round(value * 1e9));
}

export function recordingRange(range: NonNullable<PlaybackAction['range']>, start: bigint) {
  return {
    startNs: String(recordingTimestamp(range.start, start)),
    endNs: String(recordingTimestamp(range.end, start)),
  };
}

export function lastIndexAtOrBefore<T extends number | bigint>(times: readonly T[], time: T) {
  for (let index = times.length - 1; index >= 0; index--) {
    if (times[index] <= time) return index;
  }
  return -1;
}
