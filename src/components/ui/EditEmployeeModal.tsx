import { useEffect, useState, type JSX } from 'react';
import { FormModal, useModalForm } from '@/components/ui/FormModal';
import { slugify } from '@/lib/slugify';
import type { Employee } from '@/types';

export type EditEmployeeModalProps = {
  open: boolean;
  employee: Employee | null;
  onClose: () => void;
  onSave: (oldTabName: string, newTabName: string, newDisplayName: string) => Promise<void>;
  existing: readonly Employee[];
};

export function EditEmployeeModal({
  open,
  employee,
  onClose,
  onSave,
  existing,
}: EditEmployeeModalProps): JSX.Element | null {
  const [displayName, setDisplayName] = useState('');
  const [tabName, setTabName] = useState('');
  const [tabNameManuallyEdited, setTabNameManuallyEdited] = useState(false);

  const isOpen = open && employee !== null;
  const { inputRef: displayRef, submitting, error, submit, onKeyDown } = useModalForm({
    open: isOpen,
    onClose,
    resetKey: employee,
  });

  useEffect(() => {
    if (open && employee) {
      setDisplayName(employee.displayName);
      setTabName(employee.tabName);
      setTabNameManuallyEdited(false);
    }
  }, [open, employee]);

  if (!open || !employee) return null;

  const suggestedTab = slugify(displayName);
  const effectiveTab = tabNameManuallyEdited ? tabName : suggestedTab || tabName;

  const otherExisting = existing.filter((e) => e.tabName !== employee.tabName);
  const collision = effectiveTab !== '' && otherExisting.some((e) => e.tabName === effectiveTab);
  const tabChanged = effectiveTab !== employee.tabName;
  const displayChanged = displayName.trim() !== employee.displayName;

  const canSubmit = !submitting && effectiveTab.length > 0 && !collision && (tabChanged || displayChanged);

  const handleDisplayChange = (val: string) => {
    setDisplayName(val);
    if (!tabNameManuallyEdited) {
      setTabName(slugify(val));
    }
  };

  const handleTabChange = (val: string) => {
    setTabName(val);
    setTabNameManuallyEdited(true);
  };

  const applySuggested = () => {
    setTabName(suggestedTab);
    setTabNameManuallyEdited(true);
  };

  const handleSubmit = (): Promise<void> =>
    submit(canSubmit, () => onSave(employee.tabName, effectiveTab, displayName.trim()));

  return (
    <FormModal
      open={isOpen}
      titleId="edit-employee-title"
      title="Edit Employee"
      description="Update display name and/or the Google Sheet tab identifier."
      error={error}
      errorTitle="Save failed"
      canSubmit={canSubmit}
      submitting={submitting}
      submitLabel="Save Changes"
      submittingLabel="Saving…"
      onClose={onClose}
      onSubmit={() => void handleSubmit()}
    >
      <div className="space-y-3">
        <div className="space-y-2">
          <label className="text-sm font-medium" htmlFor="edit-display-name">
            Display name
          </label>
          <input
            ref={displayRef}
            id="edit-display-name"
            type="text"
            value={displayName}
            onChange={(e) => handleDisplayChange(e.target.value)}
            onKeyDown={onKeyDown(() => void handleSubmit())}
            placeholder="e.g. Jocelyn Vander Tuin"
            className="w-full rounded-md border border-border bg-surface-2 px-3 py-2 text-sm"
          />
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <label className="text-sm font-medium" htmlFor="edit-tab-name">
              Sheet tab name (slug)
            </label>
            <button
              type="button"
              onClick={applySuggested}
              className="text-xs text-primary hover:underline"
            >
              Use suggested
            </button>
          </div>
          <input
            id="edit-tab-name"
            type="text"
            value={tabName}
            onChange={(e) => handleTabChange(e.target.value)}
            className="w-full rounded-md border border-border bg-surface-2 px-3 py-2 font-mono text-sm"
          />
          <p className="text-xs text-muted">
            Must be unique, lowercase letters, numbers, and hyphens. Changing this renames the tab in the Google Sheet.
          </p>
          {suggestedTab && suggestedTab !== tabName && !tabNameManuallyEdited && (
            <p className="text-xs text-muted">
              Suggested from display: <code className="font-mono">{suggestedTab}</code>
            </p>
          )}
          {collision ? (
            <p className="text-xs text-danger">
              Another employee already uses this tab name.
            </p>
          ) : null}
        </div>
      </div>
    </FormModal>
  );
}
