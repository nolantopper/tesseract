import { Icon } from './Icon';

const states = {
  pending: { label: 'Changes pending…', icon: 'clock' },
  saving: { label: 'Saving…', icon: 'spinner' },
  saved: { label: 'Saved', icon: 'check' },
  error: { label: 'Autosave failed', icon: 'close' },
} as const;

export function SaveStatus({ state, label }: { state?: keyof typeof states; label?: string }) {
  const status = state && states[state];
  return (
    <div className="save-status" role="status" data-saving={state === 'saving' || undefined}>
      {status && (
        <>
          <span className="save-status-icon">
            <Icon name={status.icon} />
          </span>
          {label ?? status.label}
        </>
      )}
    </div>
  );
}
