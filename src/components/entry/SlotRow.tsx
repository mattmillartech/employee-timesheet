import { useId, useRef, type JSX } from 'react';
import { X } from 'lucide-react';
import clsx from 'clsx';
import { TimeInput } from './TimeInput';
import {
  calculateHours,
  formatHours,
  isOvernightSlot,
  isValidHHMM,
  isZeroDurationSlot,
} from '@/lib/timeUtils';
import type { DisplayMode, Slot } from '@/types';

export type SlotRowProps = {
  slot: Slot;
  displayMode: DisplayMode;
  onChange: (partial: Partial<Slot>) => void;
  onDelete: () => void;
  /** True while an in-flight write is resolving for this slot. */
  saving?: boolean;
  /** Inline error message to show (e.g. "save failed — retry"). */
  error?: string | null;
  onRetry?: () => void;
  /** Parent registers input elements so it can focus them programmatically. */
  registerInput?: (field: 'start' | 'end', el: HTMLInputElement | null) => void;
  /** Fired when the user presses Enter on the End field — parent advances focus. */
  onEndEnter?: () => void;
  /** Fired when the user presses Ctrl/Cmd+Enter anywhere in the row — parent adds another slot. */
  onAddAnother?: () => void;
};

export function SlotRow({
  slot,
  displayMode,
  onChange,
  onDelete,
  saving,
  error,
  onRetry,
  registerInput,
  onEndEnter,
  onAddAnother,
}: SlotRowProps): JSX.Element {
  const isBreak = slot.slotType === 'break';
  const complete = isValidHHMM(slot.start) && isValidHHMM(slot.end);
  const overnight = complete && isOvernightSlot(slot.start, slot.end);
  const zeroDuration = complete && isZeroDurationSlot(slot.start, slot.end);
  const hours = complete ? calculateHours(slot.start, slot.end, slot.slotType) : slot.hours;

  const errorId = useId();
  const endRef = useRef<HTMLInputElement | null>(null);
  const assignEndRef = (el: HTMLInputElement | null): void => {
    endRef.current = el;
    registerInput?.('end', el);
  };

  return (
    <div
      className={clsx(
        'flex flex-col gap-1.5 py-2 px-2.5 sm:px-3 rounded-md border transition-colors',
        error
          ? isBreak
            ? 'bg-surface-2 border-danger/60'
            : 'bg-surface border-danger/60'
          : isBreak
            ? 'bg-surface-2 border-border/60'
            : 'bg-surface border-border',
      )}
    >
      <div className="flex flex-wrap sm:flex-nowrap items-center gap-x-2 gap-y-2 sm:gap-3">
        <span
          className={clsx(
            'inline-flex items-center justify-center text-xs font-medium rounded px-1.5 sm:px-2 py-0.5 w-13 sm:w-16 shrink-0 select-none',
            isBreak ? 'bg-muted/20 text-muted' : 'bg-primary/10 text-primary',
          )}
        >
          {isBreak ? 'Break' : 'Work'}
        </span>

        <div className="flex items-center gap-1 sm:gap-3 shrink-0">
          <TimeInput
            ref={(el) => registerInput?.('start', el)}
            value={slot.start}
            displayMode={displayMode}
            ariaLabel={`${isBreak ? 'Break' : 'Work'} start time`}
            onCommit={(v) => {
              const nextHours =
                isValidHHMM(v) && isValidHHMM(slot.end)
                  ? calculateHours(v, slot.end, slot.slotType)
                  : 0;
              onChange({ start: v, hours: nextHours });
            }}
            onAutoComplete={() => {
              // 4 digits typed → immediately hop to the End field so "0700" and
              // "1500" can be typed back-to-back without hitting Tab.
              endRef.current?.focus();
            }}
            onCtrlEnter={onAddAnother}
          />

          <span className="text-muted select-none" aria-hidden>
            →
          </span>

          <TimeInput
            ref={assignEndRef}
            value={slot.end}
            displayMode={displayMode}
            ariaLabel={`${isBreak ? 'Break' : 'Work'} end time`}
            onCommit={(v) => {
              const nextHours =
                isValidHHMM(slot.start) && isValidHHMM(v)
                  ? calculateHours(slot.start, v, slot.slotType)
                  : 0;
              onChange({ end: v, hours: nextHours });
            }}
            onEnter={onEndEnter}
            onCtrlEnter={onAddAnother}
          />
        </div>

        <span
          className={clsx(
            'inline-flex items-center gap-1.5 font-mono tabular-nums text-sm',
            complete ? 'text-fg' : 'text-muted',
            isBreak && 'text-muted',
          )}
        >
          <span className="sm:w-20 sm:text-right">{complete ? `${formatHours(hours)}h` : '—'}</span>
          {overnight ? (
            <span
              className="text-[11px] font-medium px-1 py-0.5 rounded bg-accent/15 text-accent leading-none"
              title="Crosses midnight (ends next day)"
            >
              +1d
            </span>
          ) : null}
        </span>

        <div className="ml-auto flex items-center gap-2 shrink-0">
          {saving ? (
            <span className="text-xs text-muted animate-pulse">Saving…</span>
          ) : null}
          {error ? (
            <button
              type="button"
              onClick={onRetry}
              aria-describedby={errorId}
              className="text-xs font-medium text-danger underline-offset-2 hover:underline"
            >
              Retry
            </button>
          ) : null}
          <button
            type="button"
            onClick={onDelete}
            aria-label={`Delete ${isBreak ? 'break' : 'work'} slot`}
            className="p-1 rounded hover:bg-danger/10 text-muted hover:text-danger"
          >
            <X className="w-4 h-4" aria-hidden />
          </button>
        </div>
      </div>

      {zeroDuration ? (
        <p role="status" className="text-xs text-accent">
          {slot.rowIndex === undefined
            ? '0.00h — zero-hour slots do not save. Adjust start or end time.'
            : '0.00h — start and end times are identical.'}
        </p>
      ) : null}
      {error ? (
        <p id={errorId} role="alert" className="text-xs text-danger break-words">
          {error}
        </p>
      ) : null}
    </div>
  );
}
