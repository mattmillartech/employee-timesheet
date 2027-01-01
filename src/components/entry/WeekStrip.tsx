import type { JSX } from 'react';
import clsx from 'clsx';
import { addDays, format } from '@/lib/dateUtils';
import { formatHours } from '@/lib/timeUtils';
import { toISODate } from '@/lib/sheetsApi';
import { DAY_ABBREVIATIONS } from '@/lib/constants';
import type { Slot } from '@/types';

export type WeekStripProps = {
  sunday: Date;
  selectedDate: string;
  slotsByDate: Map<string, Slot[]>;
  errorsByDate?: Map<string, number>;
  onSelect: (iso: string) => void;
};

export function WeekStrip({
  sunday,
  selectedDate,
  slotsByDate,
  errorsByDate,
  onSelect,
}: WeekStripProps): JSX.Element {
  const days = Array.from({ length: 7 }, (_, i) => addDays(sunday, i));

  return (
    <div
      role="tablist"
      aria-label="Week days"
      className="grid grid-cols-7 gap-2"
      onKeyDown={(e) => {
        const isPrev = e.key === 'ArrowLeft' || e.key === 'ArrowUp';
        const isNext = e.key === 'ArrowRight' || e.key === 'ArrowDown';
        if (!isPrev && !isNext) return;
        e.preventDefault();
        const idx = days.findIndex((d) => toISODate(d) === selectedDate);
        const next = isNext ? Math.min(6, idx + 1) : Math.max(0, idx - 1);
        const day = days[next];
        if (day) onSelect(toISODate(day));
      }}
    >
      {days.map((d, i) => {
        const iso = toISODate(d);
        const daySlots = slotsByDate.get(iso) ?? [];
        const total = daySlots.reduce((sum, s) => sum + s.hours, 0);
        const errorCount = errorsByDate?.get(iso) ?? 0;
        const hasErrors = errorCount > 0;
        const isSelected = iso === selectedDate;
        const hasEntries = total !== 0 || daySlots.some((s) => s.rowIndex !== undefined);
        const dayLabel = DAY_ABBREVIATIONS[i];
        const dateNum = format(d, 'd');
        const errorLabel =
          errorCount === 1 ? '1 unsaved error' : `${errorCount} unsaved errors`;
        return (
          <button
            key={iso}
            role="tab"
            aria-selected={isSelected ? 'true' : 'false'}
            aria-label={
              hasErrors
                ? `${dayLabel} ${dateNum}, ${hasEntries ? `${formatHours(total)}h` : 'no entries'}, ${errorLabel}`
                : undefined
            }
            tabIndex={isSelected ? 0 : -1}
            type="button"
            onClick={() => onSelect(iso)}
            className={clsx(
              'relative flex flex-col items-center justify-center rounded-lg border py-3 px-2 transition-colors',
              isSelected
                ? 'bg-primary text-primary-fg border-primary shadow-sm'
                : hasErrors
                  ? 'bg-danger/5 border-danger/60 hover:bg-danger/10'
                  : 'bg-surface border-border hover:bg-surface-2',
            )}
          >
            {hasErrors ? (
              <span
                aria-hidden="true"
                className={clsx(
                  'absolute top-1.5 right-1.5 inline-flex items-center justify-center min-w-4 h-4 px-1 rounded-full text-[10px] font-semibold leading-none',
                  isSelected ? 'bg-primary-fg text-danger' : 'bg-danger text-primary-fg',
                )}
              >
                !
              </span>
            ) : null}
            <span
              className={clsx(
                'text-xs font-medium tracking-wide',
                isSelected ? 'text-primary-fg/90' : 'text-muted',
              )}
            >
              {dayLabel}
            </span>
            <span
              className={clsx(
                'text-lg font-semibold tabular-nums',
                isSelected ? 'text-primary-fg' : 'text-fg',
              )}
            >
              {dateNum}
            </span>
            <span
              className={clsx(
                'text-xs tabular-nums mt-1',
                isSelected
                  ? 'text-primary-fg/90'
                  : hasErrors
                    ? 'text-danger font-medium'
                    : hasEntries
                      ? 'text-success'
                      : 'text-muted/60',
              )}
            >
              {hasEntries ? `${formatHours(total)}h` : '—'}
            </span>
          </button>
        );
      })}
    </div>
  );
}
