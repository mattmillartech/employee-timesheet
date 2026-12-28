import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { EmployeeDropdown } from '@/components/ui/EmployeeDropdown';
import type { Employee } from '@/types';

afterEach(() => {
  cleanup();
});

const EMPLOYEES: Employee[] = [
  { tabName: 'emp_alice', displayName: 'Alice', active: true, color: '#3b82f6', sortOrder: 0 },
  { tabName: 'emp_bob', displayName: 'Bob', active: true, color: '#10b981', sortOrder: 1 },
  { tabName: 'emp_carol', displayName: 'Carol', active: false, color: '#f59e0b', sortOrder: 2 },
];

describe('EmployeeDropdown', () => {
  it('renders only active employees and displays the selected employee for screen readers', () => {
    render(
      <EmployeeDropdown
        employees={EMPLOYEES}
        value="emp_alice"
        onChange={vi.fn()}
      />,
    );

    const select = screen.getByLabelText('Employee') as HTMLSelectElement;
    const options = Array.from(select.options);

    expect(options.map((opt) => ({ value: opt.value, text: opt.text }))).toEqual([
      { value: 'emp_alice', text: 'Alice' },
      { value: 'emp_bob', text: 'Bob' },
    ]);
    expect(select.value).toBe('emp_alice');
    expect(screen.getByText('Selected: Alice')).toBeTruthy();
  });

  it('renders disabled empty-list fallback when there are no active employees', () => {
    const inactiveOnly = EMPLOYEES.filter((e) => !e.active);

    render(
      <EmployeeDropdown
        employees={inactiveOnly}
        value=""
        onChange={vi.fn()}
      />,
    );

    const select = screen.getByLabelText('Employee') as HTMLSelectElement;
    const options = Array.from(select.options);

    expect(options).toHaveLength(1);
    expect(options[0]?.text).toBe('No active employees');
    expect(options[0]?.value).toBe('');
    expect(options[0]?.disabled).toBe(true);
    expect(screen.getByText('Selected: none')).toBeTruthy();
  });

  it('calls onChange directly with the selected tabName', () => {
    const onChange = vi.fn();

    render(
      <EmployeeDropdown
        employees={EMPLOYEES}
        value="emp_alice"
        onChange={onChange}
      />,
    );

    const select = screen.getByLabelText('Employee') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'emp_bob' } });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('emp_bob');
  });

  it('forwards tabName values without intercepting former sentinel values', () => {
    const onChange = vi.fn();
    const employeesWithSentinels: Employee[] = [
      { tabName: 'emp_alice', displayName: 'Alice', active: true, color: '#3b82f6', sortOrder: 0 },
      { tabName: '__add__', displayName: 'Add Tab', active: true, color: '#10b981', sortOrder: 1 },
      { tabName: '__manage__', displayName: 'Manage Tab', active: true, color: '#f59e0b', sortOrder: 2 },
    ];

    render(
      <EmployeeDropdown
        employees={employeesWithSentinels}
        value="emp_alice"
        onChange={onChange}
      />,
    );

    const select = screen.getByLabelText('Employee') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: '__add__' } });
    fireEvent.change(select, { target: { value: '__manage__' } });

    expect(onChange).toHaveBeenNthCalledWith(1, '__add__');
    expect(onChange).toHaveBeenNthCalledWith(2, '__manage__');
  });

  it('renders screen-reader fallback when value does not match any employee', () => {
    render(
      <EmployeeDropdown
        employees={EMPLOYEES}
        value="nonexistent"
        onChange={vi.fn()}
      />,
    );

    expect(screen.getByText('Selected: none')).toBeTruthy();
  });
});
