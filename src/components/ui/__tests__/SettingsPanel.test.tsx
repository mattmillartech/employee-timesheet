import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DragEndEvent } from '@dnd-kit/core';
import type { Employee } from '@/types';

const mockToastError = vi.fn();
let capturedOnDragEnd: ((event: DragEndEvent) => void) | undefined;

vi.mock('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => mockToastError(...args),
    success: vi.fn(),
  },
}));

vi.mock('@dnd-kit/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dnd-kit/core')>();
  return {
    ...actual,
    DndContext: ({
      children,
      onDragEnd,
    }: {
      children: React.ReactNode;
      onDragEnd?: (event: DragEndEvent) => void;
    }) => {
      capturedOnDragEnd = onDragEnd;
      return <div>{children}</div>;
    },
  };
});

import { SettingsPanel } from '../SettingsPanel';

const EMPLOYEES: Employee[] = [
  { tabName: 'alice', displayName: 'Alice', active: true, color: '', sortOrder: 1 },
  { tabName: 'bob', displayName: 'Bob', active: false, color: '', sortOrder: 2 },
];

beforeEach(() => {
  capturedOnDragEnd = undefined;
  mockToastError.mockReset();
});

afterEach(() => {
  cleanup();
});

describe('SettingsPanel', () => {
  it('exposes non-inverted aria-pressed and employee-specific accessible labels on visibility buttons', () => {
    render(
      <SettingsPanel
        employees={EMPLOYEES}
        onReorder={vi.fn().mockResolvedValue(undefined)}
        onToggleActive={vi.fn().mockResolvedValue(undefined)}
        onAddEmployee={vi.fn()}
      />,
    );

    const aliceToggle = screen.getByRole('button', { name: 'Alice active' });
    const bobToggle = screen.getByRole('button', { name: 'Bob active' });

    expect(aliceToggle.getAttribute('aria-pressed')).toBe('true');
    expect(bobToggle.getAttribute('aria-pressed')).toBe('false');
  });

  it('disables only the saving row visibility toggle while onToggleActive is pending', async () => {
    let resolveToggle!: () => void;
    const onToggleActive = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveToggle = resolve;
        }),
    );

    render(
      <SettingsPanel
        employees={EMPLOYEES}
        onReorder={vi.fn().mockResolvedValue(undefined)}
        onToggleActive={onToggleActive}
        onAddEmployee={vi.fn()}
      />,
    );

    const aliceToggle = screen.getByRole('button', { name: 'Alice active' }) as HTMLButtonElement;
    const bobToggle = screen.getByRole('button', { name: 'Bob active' }) as HTMLButtonElement;

    fireEvent.click(aliceToggle);

    expect(aliceToggle.disabled).toBe(true);
    expect(aliceToggle.textContent).toContain('Saving…');
    expect(bobToggle.disabled).toBe(false);

    resolveToggle();
    await waitFor(() => {
      expect(aliceToggle.disabled).toBe(false);
    });
  });

  it('rolls back optimistic order and shows an error toast when onReorder rejects', async () => {
    let rejectReorder!: (err: Error) => void;
    const onReorder = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectReorder = reject;
        }),
    );

    render(
      <React.StrictMode>
        <SettingsPanel
          employees={EMPLOYEES}
          onReorder={onReorder}
          onToggleActive={vi.fn().mockResolvedValue(undefined)}
          onAddEmployee={vi.fn()}
        />
      </React.StrictMode>,
    );

    const getRowOrder = () =>
      screen
        .getAllByRole('listitem')
        .map((li) => li.textContent?.includes('Alice') ? 'alice' : 'bob');

    expect(getRowOrder()).toEqual(['alice', 'bob']);

    // Simulate drag end moving bob above alice
    expect(capturedOnDragEnd).toBeDefined();
    capturedOnDragEnd!({
      active: { id: 'bob' },
      over: { id: 'alice' },
    } as unknown as DragEndEvent);

    await waitFor(() => {
      expect(getRowOrder()).toEqual(['bob', 'alice']);
    });
    expect(screen.getByText('Saving order…')).toBeTruthy();

    // Reject the Sheets reorder write
    rejectReorder(new Error('Network write failed'));

    await waitFor(() => {
      expect(getRowOrder()).toEqual(['alice', 'bob']);
    });
    expect(mockToastError).toHaveBeenCalledWith(
      "Couldn't save employee order: Network write failed",
    );
  });
});
