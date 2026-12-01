import { useEffect, useEffectEvent, useRef } from 'react';
import type { ViewerProps } from '../../shared/types';
import type { ViewAction } from '../../shared/view';

export function usePreviewCommand<K extends ViewAction['kind']>(
  command: ViewerProps['command'],
  onResult: ViewerProps['onCommandResult'],
  kind: K,
  apply: (
    action: Extract<ViewAction, { kind: K }>,
    signal?: AbortSignal,
  ) => string | Promise<string>,
) {
  const handled = useRef<string>(undefined);
  const run = useEffectEvent(async (request: NonNullable<ViewerProps['command']>) => {
    if (request.signal?.aborted) return;
    try {
      const result = await apply(
        request.action as Extract<ViewAction, { kind: K }>,
        request.signal,
      );
      if (!request.signal?.aborted) onResult?.(request.id, result);
    } catch (error) {
      if (!request.signal?.aborted)
        onResult?.(
          request.id,
          error instanceof Error ? error.message : 'Couldn’t update the preview.',
          true,
        );
    }
  });
  useEffect(() => {
    if (!command || command.action.kind !== kind || handled.current === command.id) return;
    handled.current = command.id;
    void run(command);
  }, [command, kind]);
}
