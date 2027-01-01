import { useEffect, useRef, useState, type JSX } from 'react';
import { ChevronDown, ChevronRight, X } from 'lucide-react';
import { slugify, TAB_NAME_RE } from '@/lib/slugify';
import { translateError } from '@/lib/errorMessages';
import { UI_COPY } from '@/lib/uiCopy';
import type { Employee } from '@/types';
import { ModalDialog } from './ModalDialog';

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
}: EditEmployeeModalProps): JSX.Element {
  const [displayName, setDisplayName] = useState('');
  const [tabName, setTabName] = useState('');
  const [tabNameManuallyEdited, setTabNameManuallyEdited] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const displayRef = useRef<HTMLInputElement>(null);

  const isOpen = open && employee !== null;

  useEffect(() => {
    if (open && employee) {
      setDisplayName(employee.displayName);
      setTabName(employee.tabName);
      setTabNameManuallyEdited(false);
      setShowAdvanced(false);
      setError(null);
      setSubmitting(false);
    }
  }, [open, employee]);

  const suggestedTab = slugify(displayName);
  const effectiveTab = (tabNameManuallyEdited ? tabName : suggestedTab || tabName).trim();

  const otherExisting = employee ? existing.filter((e) => e.tabName !== employee.tabName) : [];
  const invalidTab = effectiveTab.length > 0 && !TAB_NAME_RE.test(effectiveTab);
  const collision = effectiveTab !== '' && otherExisting.some((e) => e.tabName === effectiveTab);
  const displayEmpty = displayName.trim().length === 0;
  const tabChanged = employee ? effectiveTab !== employee.tabName : false;
  const displayChanged = employee ? displayName.trim() !== employee.displayName : false;

  const canSubmit =
    !submitting &&
    employee !== null &&
    effectiveTab.length > 0 &&
    !invalidTab &&
    !collision &&
    !displayEmpty &&
    (tabChanged || displayChanged);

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

  const handleSubmit = async (): Promise<void> => {
    if (!canSubmit || !employee) return;
    setSubmitting(true);
    setError(null);
    try {
      await onSave(employee.tabName, effectiveTab, displayName.trim());
      onClose();
    } catch (err) {
      setError(translateError(err, 'employee'));
      setSubmitting(false);
    }
  };

  return (
    <ModalDialog
      open={isOpen}
      onClose={onClose}
      labelledBy="edit-employee-title"
      initialFocusRef={displayRef}
    >
      {employee ? (
        <>
          <header className="flex items-start justify-between">
            <div>
              <h2 id="edit-employee-title" className="text-lg font-semibold">
                Edit Employee
              </h2>
              <p className="text-sm text-muted">
                Update this employee&apos;s display name.
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="p-1 rounded hover:bg-surface-2"
            >
              <X className="w-4 h-4" aria-hidden />
            </button>
          </header>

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
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleSubmit();
                  }
                }}
                placeholder={UI_COPY.employee.placeholder}
                className="w-full rounded-md border border-border bg-surface-2 px-3 py-2 text-sm"
              />
              {collision ? (
                <p role="alert" className="text-xs text-danger">
                  {UI_COPY.employee.duplicateNameError}
                </p>
              ) : null}
            </div>

            <div className="pt-1">
              <button
                type="button"
                onClick={() => setShowAdvanced((prev) => !prev)}
                aria-expanded={showAdvanced}
                className="inline-flex items-center gap-1 text-xs font-medium text-muted hover:text-fg"
              >
                {showAdvanced ? (
                  <ChevronDown className="w-3.5 h-3.5" aria-hidden />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5" aria-hidden />
                )}
                <span>Advanced</span>
              </button>

              {showAdvanced ? (
                <div className="mt-2 space-y-2 rounded-md border border-border bg-surface-2/50 p-3">
                  <div className="flex items-center justify-between">
                    <label className="text-sm font-medium" htmlFor="edit-tab-name">
                      Google Sheet tab name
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
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleSubmit();
                      }
                    }}
                    aria-invalid={invalidTab || collision ? 'true' : undefined}
                    aria-describedby={invalidTab ? 'edit-tab-name-error' : 'edit-tab-name-hint'}
                    className="w-full rounded-md border border-border bg-surface-2 px-3 py-2 font-mono text-sm"
                  />
                  <p id="edit-tab-name-hint" className="text-xs text-muted">
                    Must be unique and use lowercase letters, numbers, and hyphens. Changing this
                    renames the tab in your Google Sheet.
                  </p>
                  {suggestedTab && suggestedTab !== tabName && !tabNameManuallyEdited && (
                    <p className="text-xs text-muted">
                      Suggested from display name: <code className="font-mono">{suggestedTab}</code>
                    </p>
                  )}
                  {invalidTab ? (
                    <p id="edit-tab-name-error" role="alert" className="text-xs text-danger">
                      Tab name must start with a lowercase letter or number, contain only lowercase letters, numbers, and hyphens, and be at most 63 characters.
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>

          {error ? (
            <div role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-3 text-sm">
              <p className="font-medium text-danger">Save failed</p>
              <p className="mt-1 text-fg/80 break-words">{error}</p>
            </div>
          ) : null}

          <footer className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-border bg-surface-2 px-3 py-2 text-sm hover:bg-border"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void handleSubmit()}
              disabled={!canSubmit}
              className="rounded-md bg-primary text-primary-fg px-4 py-2 text-sm font-medium hover:opacity-95 disabled:opacity-50 disabled:cursor-not-allowed transition-opacity"
            >
              {submitting ? 'Saving…' : 'Save Changes'}
            </button>
          </footer>
        </>
      ) : null}
    </ModalDialog>
  );
}
