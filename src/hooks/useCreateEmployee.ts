import { useCallback } from 'react';
import { toast } from 'sonner';
import { useSheet } from '@/contexts/SheetContext';
import { isAccountSwitchedError, useSheetRunner } from '@/hooks/useSheetData';
import { createEmployeeTab, initOrRebuildDashboardTab } from '@/lib/sheetsApi';

export type CreateEmployeeInput = {
  displayName: string;
  tabName: string;
};

/**
 * Shared employee-creation handler used by SettingsPage, DashboardPage, and EntryPage
 * so adding an employee from any empty-roster banner or dropdown creates the tab,
 * refreshes SheetContext, and syncs the Dashboard tab consistently.
 */
export function useCreateEmployee(): (input: CreateEmployeeInput) => Promise<void> {
  const { sheetId, employees = [], refreshEmployees } = useSheet();
  const run = useSheetRunner();

  return useCallback(
    async ({ displayName, tabName }: CreateEmployeeInput): Promise<void> => {
      const nextSort =
        employees.length > 0 ? Math.max(...employees.map((e) => e.sortOrder)) + 1 : 1;
      await run((t) => createEmployeeTab(sheetId, tabName, displayName, t, nextSort));
      toast.success(`Added ${displayName}`);
      if (refreshEmployees) {
        await refreshEmployees();
      }
      try {
        await run((t) =>
          initOrRebuildDashboardTab(
            sheetId,
            [
              ...employees.filter((e) => e.active),
              {
                tabName,
                displayName,
                active: true,
                color: '',
                sortOrder: nextSort,
              },
            ],
            t,
          ),
        );
      } catch (err) {
        if (isAccountSwitchedError(err)) return;
        toast.warning(
          `Dashboard sync failed (employees saved): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
    [employees, refreshEmployees, run, sheetId],
  );
}
