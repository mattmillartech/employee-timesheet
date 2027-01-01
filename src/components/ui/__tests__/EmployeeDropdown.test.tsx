import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EmployeeDropdown } from '../EmployeeDropdown';

describe('EmployeeDropdown', () => {
  afterEach(() => {
    cleanup();
  });

  it('shows Add Employee and Manage Employees actions even when active roster is empty', () => {
    const onChange = vi.fn();
    const onAddEmployee = vi.fn();
    const onManage = vi.fn();

    render(
      <EmployeeDropdown
        employees={[]}
        value=""
        onChange={onChange}
        onAddEmployee={onAddEmployee}
        onManage={onManage}
      />,
    );

    const select = screen.getByLabelText('Employee');
    expect(screen.getByRole('option', { name: 'No active employees' })).toBeTruthy();
    expect(screen.getByRole('option', { name: '+ Add Employee' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Manage Employees' })).toBeTruthy();

    fireEvent.change(select, { target: { value: '__add__' } });
    expect(onAddEmployee).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.change(select, { target: { value: '__manage__' } });
    expect(onManage).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
  });
});
