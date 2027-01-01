import { useEffect, useState, type JSX } from 'react';
import { FormModal, useModalForm } from '@/components/ui/FormModal';
import { slugify } from '@/lib/slugify';
import type { Employee } from '@/types';

export type AddEmployeeModalProps = {
  open: boolean;
  onClose: () => void;
  onCreate: (input: { displayName: string; tabName: string }) => Promise<void>;
  existing: readonly Employee[];
};

export function AddEmployeeModal({
  open,
  onClose,
  onCreate,
  existing,
}: AddEmployeeModalProps): JSX.Element | null {
  const [displayName, setDisplayName] = useState('');
  const { inputRef, submitting, error, submit, onKeyDown } = useModalForm({ open, onClose });

  useEffect(() => {
    if (open) {
      setDisplayName('');
    }
  }, [open]);

  if (!open) return null;

  const tabName = slugify(displayName);
  const collision = tabName !== '' && existing.some((e) => e.tabName === tabName);

  const canSubmit = !submitting && tabName.length > 0 && !collision;

  const handleSubmit = (): Promise<void> =>
    submit(canSubmit, () => onCreate({ displayName: displayName.trim(), tabName }));

  return (
    <FormModal
      open={open}
      titleId="add-employee-title"
      title="Add Employee"
      description="Creates a new tab in the Google Sheet with the standard columns."
      error={error}
      errorTitle="Create failed"
      canSubmit={canSubmit}
      submitting={submitting}
      submitLabel="Create Employee"
      submittingLabel="Creating…"
      onClose={onClose}
      onSubmit={() => void handleSubmit()}
    >
      <div className="space-y-2">
        <label className="text-sm font-medium" htmlFor="emp-display-name">
          Display name
        </label>
        <input
          ref={inputRef}
          id="emp-display-name"
          type="text"
          value={displayName}
          onChange={(e) => setDisplayName(e.target.value)}
          onKeyDown={onKeyDown(() => void handleSubmit())}
          placeholder="e.g. Jane Smith"
          className="w-full rounded-md border border-border bg-surface-2 px-3 py-2 text-sm"
        />
        <p className="text-xs text-muted">
          Sheet tab name:{' '}
          <code className="font-mono">{tabName || '(type a name…)'}</code>
        </p>
        {collision ? (
          <p className="text-xs text-danger">
            An employee with that slug already exists. Try a distinct display name.
          </p>
        ) : null}
      </div>
    </FormModal>
  );
}
