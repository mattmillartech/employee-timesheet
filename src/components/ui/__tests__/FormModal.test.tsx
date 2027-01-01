import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AddEmployeeModal } from '@/components/ui/AddEmployeeModal';
import { EditEmployeeModal } from '@/components/ui/EditEmployeeModal';
import type { Employee } from '@/types';

const EXISTING: readonly Employee[] = [
  { tabName: 'alice', displayName: 'Alice', active: true, color: '', sortOrder: 1 },
  { tabName: 'bob', displayName: 'Bob', active: true, color: '', sortOrder: 2 },
];

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe('AddEmployeeModal', () => {
  it('renders nothing when closed', () => {
    const { container } = render(
      <AddEmployeeModal
        open={false}
        onClose={vi.fn()}
        onCreate={vi.fn()}
        existing={EXISTING}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('focuses the display-name input after 50ms and cancels the timer on close', () => {
    vi.useFakeTimers();
    const { rerender } = render(
      <AddEmployeeModal
        open={true}
        onClose={vi.fn()}
        onCreate={vi.fn()}
        existing={EXISTING}
      />,
    );

    const input = screen.getByLabelText('Display name') as HTMLInputElement;
    expect(document.activeElement).not.toBe(input);

    // Close before 50ms: timer should be cleared cleanly without throwing.
    rerender(
      <AddEmployeeModal
        open={false}
        onClose={vi.fn()}
        onCreate={vi.fn()}
        existing={EXISTING}
      />,
    );
    act(() => {
      vi.advanceTimersByTime(60);
    });

    // Reopen and let the 50ms timer fire.
    rerender(
      <AddEmployeeModal
        open={true}
        onClose={vi.fn()}
        onCreate={vi.fn()}
        existing={EXISTING}
      />,
    );
    const reopenedInput = screen.getByLabelText('Display name') as HTMLInputElement;
    act(() => {
      vi.advanceTimersByTime(50);
    });
    expect(document.activeElement).toBe(reopenedInput);
  });

  it('dismisses on backdrop mousedown, close button, Cancel button, and Escape key', () => {
    const onClose = vi.fn();
    render(
      <AddEmployeeModal
        open={true}
        onClose={onClose}
        onCreate={vi.fn()}
        existing={EXISTING}
      />,
    );

    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.getAttribute('aria-labelledby')).toBe('add-employee-title');

    // Mousedown inside card should not close.
    fireEvent.mouseDown(screen.getByText('Add Employee'));
    expect(onClose).not.toHaveBeenCalled();

    // Backdrop mousedown closes.
    fireEvent.mouseDown(dialog);
    expect(onClose).toHaveBeenCalledTimes(1);

    // Header close button closes.
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(2);

    // Footer Cancel button closes.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(3);

    // Escape in display-name input closes.
    fireEvent.keyDown(screen.getByLabelText('Display name'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(4);
  });

  it('blocks duplicate slugs and submits trimmed displayName with slugified tabName on Enter', async () => {
    const onClose = vi.fn();
    let resolveCreate!: () => void;
    const onCreate = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCreate = resolve;
        }),
    );

    render(
      <AddEmployeeModal
        open={true}
        onClose={onClose}
        onCreate={onCreate}
        existing={EXISTING}
      />,
    );

    const input = screen.getByLabelText('Display name');
    const submitBtn = screen.getByRole('button', { name: 'Create Employee' }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    // Duplicate slug shows collision warning and disables submit.
    fireEvent.change(input, { target: { value: 'Alice' } });
    expect(
      screen.getByText('An employee with that slug already exists. Try a distinct display name.'),
    ).toBeTruthy();
    expect(submitBtn.disabled).toBe(true);

    // Valid new employee enables submit and submits via Enter.
    fireEvent.change(input, { target: { value: '  Jane Smith  ' } });
    expect(submitBtn.disabled).toBe(false);

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(onCreate).toHaveBeenCalledWith({ displayName: 'Jane Smith', tabName: 'jane-smith' });
    expect(screen.getByRole('button', { name: 'Creating…' })).toBeTruthy();

    await act(async () => {
      resolveCreate();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows Create failed error banner on rejection and resets it on reopen', async () => {
    const onClose = vi.fn();
    const onCreate = vi.fn().mockRejectedValue(new Error('Quota exceeded'));

    const { rerender } = render(
      <AddEmployeeModal
        open={true}
        onClose={onClose}
        onCreate={onCreate}
        existing={EXISTING}
      />,
    );

    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'Charlie' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create Employee' }));
    });

    expect(screen.getByText('Create failed')).toBeTruthy();
    expect(screen.getByText('Quota exceeded')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();

    // Closing and reopening clears error and input.
    rerender(
      <AddEmployeeModal
        open={false}
        onClose={onClose}
        onCreate={onCreate}
        existing={EXISTING}
      />,
    );
    rerender(
      <AddEmployeeModal
        open={true}
        onClose={onClose}
        onCreate={onCreate}
        existing={EXISTING}
      />,
    );
    expect(screen.queryByText('Create failed')).toBeNull();
    expect((screen.getByLabelText('Display name') as HTMLInputElement).value).toBe('');
  });
});

describe('EditEmployeeModal', () => {
  it('renders nothing when open is true but employee is null', () => {
    const { container } = render(
      <EditEmployeeModal
        open={true}
        employee={null}
        onClose={vi.fn()}
        onSave={vi.fn()}
        existing={EXISTING}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('tracks manual tab edits, applies suggested slug, and binds keydown only to display name', async () => {
    const onClose = vi.fn();
    const onSave = vi.fn().mockResolvedValue(undefined);

    render(
      <EditEmployeeModal
        open={true}
        employee={EXISTING[0]!}
        onClose={onClose}
        onSave={onSave}
        existing={EXISTING}
      />,
    );

    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-labelledby')).toBe('edit-employee-title');

    const displayInput = screen.getByLabelText('Display name') as HTMLInputElement;
    const tabInput = screen.getByLabelText('Sheet tab name (slug)') as HTMLInputElement;
    const saveBtn = screen.getByRole('button', { name: 'Save Changes' }) as HTMLButtonElement;

    expect(displayInput.value).toBe('Alice');
    expect(tabInput.value).toBe('alice');
    expect(saveBtn.disabled).toBe(true);

    // Changing display name updates tab name automatically before manual edit.
    fireEvent.change(displayInput, { target: { value: 'Alice Cooper' } });
    expect(tabInput.value).toBe('alice-cooper');
    expect(saveBtn.disabled).toBe(false);

    // Manually editing tab name to a colliding slug disables submit.
    fireEvent.change(tabInput, { target: { value: 'bob' } });
    expect(screen.getByText('Another employee already uses this tab name.')).toBeTruthy();
    expect(saveBtn.disabled).toBe(true);

    // KeyDown on tab input does not close or submit.
    fireEvent.keyDown(tabInput, { key: 'Escape' });
    fireEvent.keyDown(tabInput, { key: 'Enter' });
    expect(onClose).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();

    // Clicking "Use suggested" restores the slugified display name.
    fireEvent.click(screen.getByRole('button', { name: 'Use suggested' }));
    expect(tabInput.value).toBe('alice-cooper');
    expect(saveBtn.disabled).toBe(false);

    // Pressing Enter on display-name input submits.
    await act(async () => {
      fireEvent.keyDown(displayInput, { key: 'Enter' });
    });

    expect(onSave).toHaveBeenCalledWith('alice', 'alice-cooper', 'Alice Cooper');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows Save failed error banner when onSave rejects', async () => {
    const onClose = vi.fn();
    const onSave = vi.fn().mockRejectedValue(new Error('Network error'));

    render(
      <EditEmployeeModal
        open={true}
        employee={EXISTING[0]!}
        onClose={onClose}
        onSave={onSave}
        existing={EXISTING}
      />,
    );

    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'Alice B' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    });

    expect(screen.getByText('Save failed')).toBeTruthy();
    expect(screen.getByText('Network error')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });
});
