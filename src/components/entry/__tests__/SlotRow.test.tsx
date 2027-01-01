import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { SlotRow } from '@/components/entry/SlotRow';
import type { Slot } from '@/types';

afterEach(() => {
  cleanup();
});

function makeSlot(overrides: Partial<Slot> = {}): Slot {
  return {
    slotId: 'slot-1',
    rowIndex: undefined,
    date: '2026-12-20',
    day: 'Sun',
    slotType: 'work',
    start: '22:00',
    end: '06:00',
    hours: 8,
    notes: '',
    ...overrides,
  };
}

describe('SlotRow', () => {
  it('uses responsive flex-wrap layout so badge, inputs, hours, +1d, Retry, and Delete wrap cleanly on mobile', () => {
    const { container } = render(
      <SlotRow
        slot={makeSlot({ start: '22:00', end: '06:00', hours: 8 })}
        displayMode="12h"
        onChange={vi.fn()}
        onDelete={vi.fn()}
        error="save failed"
        onRetry={vi.fn()}
      />,
    );

    const row = container.querySelector('.flex-wrap');
    expect(row).toBeTruthy();
    expect(row?.className).toContain('sm:flex-nowrap');

    expect(screen.getByText('Work')).toBeTruthy();
    expect(screen.getByLabelText('Work start time')).toBeTruthy();
    expect(screen.getByLabelText('Work end time')).toBeTruthy();
    expect(screen.getByText('8.00h')).toBeTruthy();
    expect(screen.getByText('+1d')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(screen.getByLabelText('Delete work slot')).toBeTruthy();
  });

  it('omits +1d badge on daytime slots', () => {
    render(
      <SlotRow
        slot={makeSlot({ start: '07:00', end: '15:00', hours: 8 })}
        displayMode="24h"
        onChange={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    expect(screen.getByText('8.00h')).toBeTruthy();
    expect(screen.queryByText('+1d')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('shows inline zero-hour warning when start and end times are equal', () => {
    render(
      <SlotRow
        slot={makeSlot({ rowIndex: undefined, start: '09:00', end: '09:00', hours: 0 })}
        displayMode="24h"
        onChange={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    const status = screen.getByRole('status');
    expect(status.textContent).toMatch(/0\.00h/i);
    expect(status.textContent).toMatch(/do not save/i);
    expect(screen.queryByText('+1d')).toBeNull();
  });
});
