import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Employee } from '@/types';
import { SheetsApiError } from '@/lib/resilientFetch';
import { AddEmployeeModal } from '../AddEmployeeModal';
import { EditEmployeeModal } from '../EditEmployeeModal';

const EXISTING: Employee[] = [
  { tabName: 'alice', displayName: 'Alice', active: true, color: '', sortOrder: 1 },
  { tabName: 'bob', displayName: 'Bob', active: true, color: '', sortOrder: 2 },
];

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
    if (this.open) {
      throw new DOMException('Dialog is already open', 'InvalidStateError');
    }
    this.setAttribute('open', '');
  });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
    this.removeAttribute('open');
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('AddEmployeeModal', () => {
  it('closes on dialog cancel event (Escape) from any button and announces create errors with role="alert"', async () => {
    const onClose = vi.fn();
    const onCreate = vi.fn().mockRejectedValue(new SheetsApiError(503, 'Sheets 503 unavailable'));

    render(
      <AddEmployeeModal
        open
        onClose={onClose}
        onCreate={onCreate}
        existing={EXISTING}
      />,
    );

    const input = screen.getByLabelText('Display name');
    fireEvent.change(input, { target: { value: 'Charlie' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Employee' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Create failed');
    expect(alert.textContent).toContain('Google is temporarily unavailable');
    expect(alert.textContent).not.toContain('Sheets 503 unavailable');

    // Escape from Cancel button triggers native cancel event on <dialog>
    const cancelBtn = screen.getByRole('button', { name: 'Cancel' });
    cancelBtn.focus();
    const dialog = screen.getByRole('dialog', { name: 'Add Employee' });
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('EditEmployeeModal', () => {
  it('blocks invalid tab slugs matching TAB_NAME_RE with inline alert before calling onSave', async () => {
    const onClose = vi.fn();
    const onSave = vi.fn().mockResolvedValue(undefined);

    render(
      <EditEmployeeModal
        open
        employee={EXISTING[0]!}
        onClose={onClose}
        onSave={onSave}
        existing={EXISTING}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
    const tabInput = screen.getByLabelText('Google Sheet tab name');
    const saveBtn = screen.getByRole('button', { name: 'Save Changes' }) as HTMLButtonElement;

    // Invalid characters (uppercase + spaces + leading hyphen)
    fireEvent.change(tabInput, { target: { value: 'Alice Smith!' } });
    expect(saveBtn.disabled).toBe(true);
    expect(tabInput.getAttribute('aria-invalid')).toBe('true');
    const inlineAlert = screen.getByRole('alert');
    expect(inlineAlert.textContent).toContain('lowercase letters, numbers, and hyphens');

    // Pressing Enter while invalid does not call onSave
    fireEvent.keyDown(tabInput, { key: 'Enter' });
    expect(onSave).not.toHaveBeenCalled();

    // Leading hyphen is also invalid per TAB_NAME_RE
    fireEvent.change(tabInput, { target: { value: '-alice' } });
    expect(saveBtn.disabled).toBe(true);

    // Over 63 chars is invalid
    fireEvent.change(tabInput, { target: { value: 'a'.repeat(64) } });
    expect(saveBtn.disabled).toBe(true);

    // Valid slug enables submission
    fireEvent.change(tabInput, { target: { value: 'alice-2' } });
    expect(saveBtn.disabled).toBe(false);
    expect(tabInput.getAttribute('aria-invalid')).toBeNull();

    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith('alice', 'alice-2', 'Alice');
    });
  });

  it('announces save errors with role="alert" and closes on dialog cancel event', async () => {
    const onClose = vi.fn();
    const onSave = vi.fn().mockRejectedValue(new Error('Rename failed on server'));

    render(
      <EditEmployeeModal
        open
        employee={EXISTING[0]!}
        onClose={onClose}
        onSave={onSave}
        existing={EXISTING}
      />,
    );

    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'Alice Updated' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Save failed');
    expect(alert.textContent).toContain('Something went wrong');
    expect(alert.textContent).not.toContain('Rename failed on server');

    const dialog = screen.getByRole('dialog', { name: 'Edit Employee' });
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
