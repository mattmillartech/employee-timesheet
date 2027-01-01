import { useEffect, useState, type JSX } from 'react';
import { toast } from 'sonner';
import { Check, Copy, FileSpreadsheet, ExternalLink, Plus } from 'lucide-react';
import { useAuth } from '@/contexts/AuthContext';
import { useSheet } from '@/contexts/SheetContext';
import { isAccountSwitchedError, useSheetRunner } from '@/hooks/useSheetData';
import { useCreateEmployee } from '@/hooks/useCreateEmployee';
import { AddEmployeeModal } from '@/components/ui/AddEmployeeModal';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { EditEmployeeModal } from '@/components/ui/EditEmployeeModal';
import { SettingsPanel } from '@/components/ui/SettingsPanel';
import {
  initOrRebuildDashboardTab,
  parseSheetId,
  renameEmployee,
  updateConfigOrder,
  updateEmployee,
} from '@/lib/sheetsApi';
import { translateError } from '@/lib/errorMessages';
import { UI_COPY } from '@/lib/uiCopy';
import type { DisplayMode, Employee } from '@/types';

const COMMON_TIMEZONES = [
  'America/Toronto',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'America/Vancouver',
  'America/Halifax',
  'America/St_Johns',
  'UTC',
  'Europe/London',
  'Europe/Paris',
];

export function SettingsPage(): JSX.Element {
  const {
    sheetId,
    validateAndSetSheetId,
    status: sheetStatus,
    settings,
    setTimezone,
    setDisplayMode,
    employees,
    refreshEmployees,
    createNewSheetForUser,
  } = useSheet();
  const { email } = useAuth();
  const run = useSheetRunner();
  const handleCreateEmployee = useCreateEmployee();

  const [sheetIdDraft, setSheetIdDraft] = useState(sheetId);
  const [validatingSheet, setValidatingSheet] = useState(false);
  const [sheetSwitchError, setSheetSwitchError] = useState<string | null>(null);
  const [savingTz, setSavingTz] = useState(false);
  const [savingDisplayMode, setSavingDisplayMode] = useState(false);
  const [togglingTabs, setTogglingTabs] = useState<Set<string>>(() => new Set());
  const [addOpen, setAddOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [editingEmployee, setEditingEmployee] = useState<Employee | null>(null);
  const [dashboardBusy, setDashboardBusy] = useState(false);
  const [creatingSheet, setCreatingSheet] = useState(false);
  const [createSheetConfirmOpen, setCreateSheetConfirmOpen] = useState(false);
  const [copiedSheetId, setCopiedSheetId] = useState(false);

  useEffect(() => {
    setSheetIdDraft(sheetId);
    setSheetSwitchError(null);
  }, [sheetId]);

  const syncDashboardTab = async (activeList: readonly Employee[]): Promise<void> => {
    try {
      await run((t) => initOrRebuildDashboardTab(sheetId, activeList, t));
    } catch (err) {
      if (isAccountSwitchedError(err)) return;
      toast.warning(
        `Employees were saved, but the summary sheet couldn't be updated. ${translateError(err, 'sheet')}`,
      );
    }
  };

  const handleUseSheet = async (): Promise<void> => {
    setSheetSwitchError(null);
    setValidatingSheet(true);
    try {
      const nextId = await validateAndSetSheetId(sheetIdDraft);
      setSheetIdDraft(nextId);
      toast.success('Connected to Google Sheet.');
    } catch (err) {
      if (isAccountSwitchedError(err)) return;
      setSheetSwitchError(translateError(err, 'sheet'));
    } finally {
      setValidatingSheet(false);
    }
  };

  const handleEditEmployee = (emp: Employee): void => {
    setEditingEmployee(emp);
    setEditOpen(true);
  };

  const handleSaveEmployee = async (
    oldTabName: string,
    newTabName: string,
    newDisplayName: string,
  ): Promise<void> => {
    const updated = await run((t) => renameEmployee(sheetId, oldTabName, newTabName, newDisplayName, t));
    toast.success(`Updated ${updated.displayName}`);
    await refreshEmployees();
    // Rebuild dashboard (tab rename affects _AllSlots formulas)
    const nextActive = employees
      .map((e) => (e.tabName === oldTabName ? updated : e))
      .filter((e) => e.active);
    await syncDashboardTab(nextActive);
  };

  const handleReorder = async (orderedTabNames: string[]): Promise<void> => {
    try {
      await run((t) => updateConfigOrder(sheetId, orderedTabNames, t));
      await refreshEmployees();
      await syncDashboardTab(
        orderedTabNames
          .map((tab, i) => {
            const found = employees.find((e) => e.tabName === tab);
            if (!found) return null;
            return { ...found, sortOrder: i + 1 };
          })
          .filter((e): e is Employee => e !== null && e.active),
      );
    } catch (err) {
      toast.error(translateError(err, 'sheet'));
    }
  };

  const handleToggleActive = async (tabName: string, nextActive: boolean): Promise<void> => {
    const target = employees.find((e) => e.tabName === tabName);
    if (!target || togglingTabs.has(tabName)) return;
    const updated: Employee = { ...target, active: nextActive };
    setTogglingTabs((prev) => {
      const next = new Set(prev);
      next.add(tabName);
      return next;
    });
    try {
      await run((t) => updateEmployee(sheetId, updated, t));
      toast.success(nextActive ? `${target.displayName} active` : `${target.displayName} hidden`);
      await refreshEmployees();
      await syncDashboardTab(
        employees
          .map((e) => (e.tabName === tabName ? updated : e))
          .filter((e) => e.active),
      );
    } catch (err) {
      if (isAccountSwitchedError(err)) return;
      toast.error(translateError(err, 'sheet'));
    } finally {
      setTogglingTabs((prev) => {
        const next = new Set(prev);
        next.delete(tabName);
        return next;
      });
    }
  };

  const handleTimezoneChange = async (tz: string): Promise<void> => {
    setSavingTz(true);
    try {
      await setTimezone(tz);
      toast.success(`Timezone set to ${tz}`);
    } catch (err) {
      if (isAccountSwitchedError(err)) return;
      toast.error(translateError(err, 'sheet'));
    } finally {
      setSavingTz(false);
    }
  };

  const handleDisplayModeChange = async (mode: DisplayMode): Promise<void> => {
    if (savingDisplayMode || mode === settings.displayMode) return;
    setSavingDisplayMode(true);
    try {
      await setDisplayMode(mode);
      toast.success(`Time display set to ${mode}`);
    } catch (err) {
      if (isAccountSwitchedError(err)) return;
      toast.error(translateError(err, 'sheet'));
    } finally {
      setSavingDisplayMode(false);
    }
  };

  const handleInitDashboard = async (): Promise<void> => {
    setDashboardBusy(true);
    try {
      await run((t) => initOrRebuildDashboardTab(sheetId, employees.filter((e) => e.active), t));
      toast.success(UI_COPY.syncSummary.successToast);
    } catch (err) {
      if (isAccountSwitchedError(err)) return;
      toast.error(translateError(err, 'sheet'));
    } finally {
      setDashboardBusy(false);
    }
  };

  const handleCreateNewSheet = (): void => {
    setCopiedSheetId(false);
    setCreateSheetConfirmOpen(true);
  };

  const handleCopyCurrentSheetId = async (): Promise<void> => {
    if (!sheetId) return;
    try {
      await navigator.clipboard.writeText(sheetId);
      setCopiedSheetId(true);
      toast.success('Current sheet ID copied to clipboard.');
    } catch (err) {
      toast.error(
        `Couldn't copy sheet ID: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const handleConfirmCreateNewSheet = async (): Promise<void> => {
    setCreateSheetConfirmOpen(false);
    setCreatingSheet(true);
    try {
      const newId = await createNewSheetForUser();
      setSheetIdDraft(newId);
      toast.success('New sheet created and now active.');
    } catch (err) {
      if (isAccountSwitchedError(err)) return;
      toast.error(translateError(err, 'sheet'));
    } finally {
      setCreatingSheet(false);
    }
  };

  return (
    <section className="max-w-3xl space-y-8">
      <header>
        <h2 className="text-xl font-semibold">Settings</h2>
        <p className="text-muted text-sm">
          Manage employees, your connected Google Sheet, and display preferences.
        </p>
      </header>

      {/* Employees */}
      <div className="rounded-xl border border-border bg-surface p-5">
        <SettingsPanel
          employees={employees}
          onReorder={handleReorder}
          onToggleActive={handleToggleActive}
          onAddEmployee={() => setAddOpen(true)}
          onEditEmployee={handleEditEmployee}
          busyTabs={togglingTabs}
        />
      </div>

      {/* Google Sheet */}
      <div className="rounded-xl border border-border bg-surface p-5 space-y-4">
        <div>
          <h3 className="font-medium">Google Sheet</h3>
          <p className="text-xs text-muted">
            Your selected Google Sheet syncs automatically across devices using your Google Drive.
            Switch sheets by pasting a Google Sheets URL or sheet ID, or create a new one.
          </p>
        </div>

        {sheetId ? (
          <div className="text-sm bg-surface-2 rounded-md border border-border p-3 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-muted text-xs">Active sheet</p>
              <p className="font-mono truncate">{sheetId}</p>
            </div>
            <a
              href={`https://docs.google.com/spreadsheets/d/${sheetId}/edit`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-primary hover:underline text-sm shrink-0"
            >
              <ExternalLink className="w-4 h-4" aria-hidden />
              Open
            </a>
          </div>
        ) : (
          <p className="text-sm text-muted">No sheet configured yet.</p>
        )}

        <div className="space-y-2">
          <label className="text-sm font-medium" htmlFor="sheet-id">
            Switch to a different sheet (paste URL or ID)
          </label>
          <div className="flex gap-2">
            <input
              id="sheet-id"
              type="text"
              value={sheetIdDraft}
              onChange={(e) => {
                setSheetIdDraft(e.target.value);
                if (sheetSwitchError) setSheetSwitchError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  if (!validatingSheet && sheetIdDraft.trim()) {
                    void handleUseSheet();
                  }
                }
              }}
              className="flex-1 rounded-md border border-border bg-surface-2 px-3 py-2 font-mono text-sm"
              placeholder="Google Sheets URL or sheet ID"
              aria-invalid={sheetSwitchError ? 'true' : 'false'}
            />
            <button
              type="button"
              onClick={() => void handleUseSheet()}
              disabled={
                validatingSheet ||
                !sheetIdDraft.trim() ||
                (parseSheetId(sheetIdDraft) === sheetId && sheetStatus !== 'error')
              }
              className="rounded-md bg-primary text-primary-fg px-4 py-2 text-sm font-medium hover:opacity-95 disabled:opacity-50 transition-opacity"
            >
              {validatingSheet ? 'Checking…' : 'Use this sheet'}
            </button>
          </div>
          {sheetSwitchError ? (
            <p role="alert" className="text-xs text-danger">
              {sheetSwitchError}
            </p>
          ) : null}
          <p className="text-xs text-muted">
            Paste a full Google Sheets URL or sheet ID shared with{' '}
            {email ?? 'your Google account'}. Access is verified before saving, and your selection
            syncs across devices through your Google Drive.
          </p>
        </div>

        <div className="flex flex-wrap gap-2 pt-1">
          <button
            type="button"
            onClick={handleCreateNewSheet}
            disabled={creatingSheet}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface-2 px-3 py-2 text-sm hover:bg-border disabled:opacity-60"
          >
            <Plus className="w-4 h-4" aria-hidden />
            <span>{creatingSheet ? 'Creating…' : 'Create a new sheet in my Drive'}</span>
          </button>
          <button
            type="button"
            onClick={() => void handleInitDashboard()}
            disabled={dashboardBusy}
            title={UI_COPY.syncSummary.tooltip}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface-2 px-3 py-2 text-sm hover:bg-border disabled:opacity-60"
          >
            <FileSpreadsheet className="w-4 h-4" aria-hidden />
            <span>{dashboardBusy ? UI_COPY.syncSummary.busyLabel : UI_COPY.syncSummary.label}</span>
          </button>
        </div>
      </div>

      {/* Preferences */}
      <div className="rounded-xl border border-border bg-surface p-5 space-y-4">
        <h3 className="font-medium">Preferences</h3>

        <div className="space-y-2">
          <label className="text-sm font-medium" htmlFor="timezone">
            Timezone
          </label>
          <select
            id="timezone"
            value={settings.timezone}
            disabled={savingTz}
            onChange={(e) => void handleTimezoneChange(e.target.value)}
            className="w-full rounded-md border border-border bg-surface-2 px-3 py-2 text-sm"
          >
            {COMMON_TIMEZONES.map((tz) => (
              <option key={tz} value={tz}>
                {tz}
              </option>
            ))}
            {!COMMON_TIMEZONES.includes(settings.timezone) ? (
              <option value={settings.timezone}>{settings.timezone}</option>
            ) : null}
          </select>
          <p className="text-xs text-muted">
            Determines what counts as &ldquo;today&rdquo; for default day selection. Saved in your
            connected Google Sheet so it stays in sync across devices.
          </p>
        </div>

        <div className="space-y-2">
          <span id="time-display-label" className="block text-sm font-medium">
            Time display
          </span>
          <div
            className="inline-flex rounded-md border border-border overflow-hidden"
            role="group"
            aria-labelledby="time-display-label"
          >
            {(['24h', '12h'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                disabled={savingDisplayMode}
                onClick={() => void handleDisplayModeChange(mode)}
                className={`px-4 py-2 text-sm disabled:opacity-60 disabled:cursor-not-allowed ${
                  settings.displayMode === mode
                    ? 'bg-primary text-primary-fg'
                    : 'bg-surface-2 text-fg hover:bg-border'
                }`}
                aria-pressed={settings.displayMode === mode ? 'true' : 'false'}
              >
                {mode}
              </button>
            ))}
          </div>
          <p className="text-xs text-muted">
            Only changes how times are displayed in the app.
          </p>
        </div>
      </div>

      <AddEmployeeModal
        open={addOpen}
        onClose={() => setAddOpen(false)}
        onCreate={handleCreateEmployee}
        existing={employees}
      />

      <EditEmployeeModal
        open={editOpen}
        employee={editingEmployee}
        onClose={() => {
          setEditOpen(false);
          setEditingEmployee(null);
        }}
        onSave={handleSaveEmployee}
        existing={employees}
      />

      <ConfirmDialog
        open={createSheetConfirmOpen}
        title="Create a new Google Sheet?"
        description={`This will create a brand-new Google Sheet in ${email ?? 'your'}'s Drive and switch the app to use it. Your current sheet stays untouched — you can paste its ID back into Settings at any time to return to it.`}
        confirmLabel="Create new sheet"
        confirmBusy={creatingSheet}
        onConfirm={() => void handleConfirmCreateNewSheet()}
        onCancel={() => setCreateSheetConfirmOpen(false)}
      >
        {sheetId ? (
          <div className="rounded-md border border-border bg-surface-2 p-3 space-y-1.5">
            <p className="text-xs text-muted">Current sheet ID</p>
            <div className="flex items-center justify-between gap-2">
              <code className="font-mono text-xs truncate">{sheetId}</code>
              <button
                type="button"
                onClick={() => void handleCopyCurrentSheetId()}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2.5 py-1 text-xs font-medium hover:bg-border shrink-0"
              >
                {copiedSheetId ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-success" aria-hidden />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" aria-hidden />
                    <span>Copy ID</span>
                  </>
                )}
              </button>
            </div>
          </div>
        ) : null}
      </ConfirmDialog>
    </section>
  );
}
