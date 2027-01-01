import { useEffect, useState, type JSX } from 'react';
import { toast } from 'sonner';
import { FileSpreadsheet, ExternalLink, Plus } from 'lucide-react';
import { useAuth } from '@/contexts/AuthContext';
import { useSheet } from '@/contexts/SheetContext';
import { isAccountSwitchedError, useSheetRunner } from '@/hooks/useSheetData';
import { useCreateEmployee } from '@/hooks/useCreateEmployee';
import { AddEmployeeModal } from '@/components/ui/AddEmployeeModal';
import { EditEmployeeModal } from '@/components/ui/EditEmployeeModal';
import { SettingsPanel } from '@/components/ui/SettingsPanel';
import {
  initOrRebuildDashboardTab,
  parseSheetId,
  renameEmployee,
  updateConfigOrder,
  updateEmployee,
} from '@/lib/sheetsApi';
import type { Employee } from '@/types';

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
  const [addOpen, setAddOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [editingEmployee, setEditingEmployee] = useState<Employee | null>(null);
  const [dashboardBusy, setDashboardBusy] = useState(false);
  const [creatingSheet, setCreatingSheet] = useState(false);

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
        `Dashboard sync failed (employees saved): ${err instanceof Error ? err.message : String(err)}`,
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
      setSheetSwitchError(err instanceof Error ? err.message : String(err));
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
  };

  const handleToggleActive = async (tabName: string, nextActive: boolean): Promise<void> => {
    const target = employees.find((e) => e.tabName === tabName);
    if (!target) return;
    const updated: Employee = { ...target, active: nextActive };
    await run((t) => updateEmployee(sheetId, updated, t));
    toast.success(nextActive ? `${target.displayName} active` : `${target.displayName} hidden`);
    await refreshEmployees();
    await syncDashboardTab(
      employees
        .map((e) => (e.tabName === tabName ? updated : e))
        .filter((e) => e.active),
    );
  };

  const handleTimezoneChange = async (tz: string): Promise<void> => {
    setSavingTz(true);
    try {
      await setTimezone(tz);
      toast.success(`Timezone set to ${tz}`);
    } finally {
      setSavingTz(false);
    }
  };

  const handleInitDashboard = async (): Promise<void> => {
    setDashboardBusy(true);
    try {
      await run((t) => initOrRebuildDashboardTab(sheetId, employees.filter((e) => e.active), t));
      toast.success('Dashboard tab initialized in the Google Sheet.');
    } catch (err) {
      if (isAccountSwitchedError(err)) return;
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setDashboardBusy(false);
    }
  };

  const handleCreateNewSheet = async (): Promise<void> => {
    if (
      !window.confirm(
        `This will create a brand-new Google Sheet in ${email}'s Drive and switch the app to use it. Your current sheet stays untouched — you can always paste its ID back below to return to it. Continue?`,
      )
    ) return;
    setCreatingSheet(true);
    try {
      const newId = await createNewSheetForUser();
      setSheetIdDraft(newId);
      toast.success('New sheet created and now active.');
    } catch (err) {
      if (isAccountSwitchedError(err)) return;
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingSheet(false);
    }
  };

  return (
    <section className="p-6 max-w-3xl space-y-8">
      <header>
        <h2 className="text-xl font-semibold">Settings</h2>
        <p className="text-muted text-sm">
          Employees, Google Sheet wiring, and per-app preferences.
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
        />
      </div>

      {/* Google Sheet wiring */}
      <div className="rounded-xl border border-border bg-surface p-5 space-y-4">
        <div>
          <h3 className="font-medium">Google Sheet</h3>
          <p className="text-xs text-muted">
            Each signed-in account has its own sheet. Switch sheets by pasting a different ID or create a fresh one.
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
              className="rounded-md bg-primary text-primary-fg px-4 py-2 text-sm font-medium disabled:opacity-50"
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
            Paste a full Google Sheets URL or sheet ID. Access is verified for{' '}
            {email ?? 'the signed-in account'} before saving.
          </p>
        </div>

        <div className="flex flex-wrap gap-2 pt-1">
          <button
            type="button"
            onClick={() => void handleCreateNewSheet()}
            disabled={creatingSheet}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface-2 px-3 py-1.5 text-sm hover:bg-border disabled:opacity-60"
          >
            <Plus className="w-4 h-4" aria-hidden />
            <span>{creatingSheet ? 'Creating…' : 'Create a new sheet in my Drive'}</span>
          </button>
          <button
            type="button"
            onClick={() => void handleInitDashboard()}
            disabled={dashboardBusy}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface-2 px-3 py-1.5 text-sm hover:bg-border disabled:opacity-60"
          >
            <FileSpreadsheet className="w-4 h-4" aria-hidden />
            <span>{dashboardBusy ? 'Building…' : 'Initialize / rebuild Dashboard tab'}</span>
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
            Determines what counts as &ldquo;today&rdquo; for default day selection. Stored in
            the <code>_Settings</code> tab of the sheet so it syncs across devices.
          </p>
        </div>

        <div className="space-y-2">
          <label className="text-sm font-medium">Time display</label>
          <div className="inline-flex rounded-md border border-border overflow-hidden" role="group">
            {(['24h', '12h'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => void setDisplayMode(mode)}
                className={`px-4 py-2 text-sm ${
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
            Storage is always 24h — this toggle only changes how times render in the UI.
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
    </section>
  );
}
