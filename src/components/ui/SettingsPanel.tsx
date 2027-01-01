import { useState, type JSX } from 'react';
import {
  DndContext,
  PointerSensor,
  KeyboardSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { GripVertical, EyeOff, Eye, Pencil } from 'lucide-react';
import { toast } from 'sonner';
import clsx from 'clsx';
import type { Employee } from '@/types';

export type SettingsPanelProps = {
  employees: readonly Employee[];
  onReorder: (orderedTabNames: string[]) => Promise<void>;
  onToggleActive: (tabName: string, active: boolean) => Promise<void>;
  onAddEmployee: () => void;
  onEditEmployee?: (employee: Employee) => void;
  busyTabs?: ReadonlySet<string>;
};

export function SettingsPanel({
  employees,
  onReorder,
  onToggleActive,
  onAddEmployee,
  onEditEmployee,
  busyTabs,
}: SettingsPanelProps): JSX.Element {
  const [pendingOrder, setPendingOrder] = useState<Employee[] | null>(null);
  const [savingReorder, setSavingReorder] = useState(false);
  const [localTogglingTabs, setLocalTogglingTabs] = useState<Set<string>>(() => new Set());

  const orderedEmployees = pendingOrder ?? employees;

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const handleDragEnd = async (event: DragEndEvent): Promise<void> => {
    if (savingReorder) return;
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const oldIndex = orderedEmployees.findIndex((e) => e.tabName === active.id);
    const newIndex = orderedEmployees.findIndex((e) => e.tabName === over.id);
    if (oldIndex < 0 || newIndex < 0) return;
    const next = arrayMove([...orderedEmployees], oldIndex, newIndex);
    setPendingOrder(next);
    setSavingReorder(true);
    try {
      await onReorder(next.map((e) => e.tabName));
    } catch (err) {
      setPendingOrder(null);
      toast.error(
        `Couldn't save employee order: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setPendingOrder(null);
      setSavingReorder(false);
    }
  };

  const handleToggleRow = async (tabName: string, nextActive: boolean): Promise<void> => {
    if (busyTabs?.has(tabName) || localTogglingTabs.has(tabName)) return;
    setLocalTogglingTabs((prev) => {
      const next = new Set(prev);
      next.add(tabName);
      return next;
    });
    try {
      await onToggleActive(tabName, nextActive);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLocalTogglingTabs((prev) => {
        const next = new Set(prev);
        next.delete(tabName);
        return next;
      });
    }
  };

  const tabIds = orderedEmployees.map((e) => e.tabName);

  return (
    <div className="space-y-3">
      <header className="flex items-center justify-between">
        <div>
          <h3 className="font-medium">Employees</h3>
          <p className="text-xs text-muted">
            Drag to reorder. Hide to remove from the Entry dropdown — the employee's tab data is preserved.
          </p>
        </div>
        <button
          type="button"
          onClick={onAddEmployee}
          className="rounded-md bg-primary text-primary-fg px-3 py-1.5 text-sm font-medium hover:opacity-95 transition-opacity"
        >
          + Add Employee
        </button>
      </header>

      {savingReorder ? (
        <p className="text-xs text-muted animate-pulse" role="status">
          Saving order…
        </p>
      ) : null}

      {orderedEmployees.length === 0 ? (
        <div className="rounded-md border border-border bg-surface p-4 text-sm text-muted">
          No employees yet.
        </div>
      ) : (
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={(e) => void handleDragEnd(e)}>
          <SortableContext items={tabIds} strategy={verticalListSortingStrategy}>
            <ul className="space-y-2">
              {orderedEmployees.map((emp) => (
                <SortableRow
                  key={emp.tabName}
                  employee={emp}
                  isToggling={Boolean(busyTabs?.has(emp.tabName) || localTogglingTabs.has(emp.tabName))}
                  onToggleActive={(next) => handleToggleRow(emp.tabName, next)}
                  onEdit={() => onEditEmployee?.(emp)}
                />
              ))}
            </ul>
          </SortableContext>
        </DndContext>
      )}
    </div>
  );
}

function SortableRow({
  employee,
  isToggling,
  onToggleActive,
  onEdit,
}: {
  employee: Employee;
  isToggling: boolean;
  onToggleActive: (next: boolean) => Promise<void>;
  onEdit: () => void;
}): JSX.Element {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: employee.tabName,
  });
  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  return (
    <li
      ref={setNodeRef}
      style={style}
      className={clsx(
        'flex items-center gap-3 rounded-md border bg-surface p-3',
        isDragging ? 'border-primary shadow-md' : 'border-border',
        !employee.active && 'opacity-60',
      )}
    >
      <button
        type="button"
        {...attributes}
        {...listeners}
        aria-label={`Drag ${employee.displayName}`}
        className="p-1 rounded hover:bg-surface-2 text-muted cursor-grab active:cursor-grabbing"
      >
        <GripVertical className="w-4 h-4" aria-hidden />
      </button>
      <div className="flex-1 min-w-0">
        <div className="font-medium truncate">{employee.displayName}</div>
        <div className="text-xs text-muted font-mono truncate">{employee.tabName}</div>
      </div>
      <button
        type="button"
        onClick={onEdit}
        title="Edit name / rename tab"
        className="p-2 rounded-md border border-border bg-surface-2 hover:bg-border text-muted"
        aria-label={`Edit ${employee.displayName}`}
      >
        <Pencil className="w-4 h-4" aria-hidden />
      </button>
      <button
        type="button"
        onClick={() => void onToggleActive(!employee.active)}
        disabled={isToggling}
        className={clsx(
          'inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm disabled:opacity-60 disabled:cursor-not-allowed',
          employee.active
            ? 'border-border bg-surface-2 hover:bg-border'
            : 'border-muted/30 bg-muted/10 text-muted hover:bg-muted/20',
        )}
        aria-pressed={employee.active}
        aria-label={`${employee.displayName} active`}
      >
        {employee.active ? (
          <>
            <Eye className="w-4 h-4" aria-hidden />
            <span>{isToggling ? 'Saving…' : 'Active'}</span>
          </>
        ) : (
          <>
            <EyeOff className="w-4 h-4" aria-hidden />
            <span>{isToggling ? 'Saving…' : 'Hidden'}</span>
          </>
        )}
      </button>
    </li>
  );
}
