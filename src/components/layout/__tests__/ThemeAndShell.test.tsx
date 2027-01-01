import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

const toasterPropsSpy = vi.fn();
let mockAuthStatus: 'signed-out' | 'signed-in' = 'signed-out';

vi.mock('sonner', () => ({
  Toaster: (props: Record<string, unknown>) => {
    toasterPropsSpy(props);
    return <div data-testid="sonner-toaster" data-theme={String(props.theme ?? '')} />;
  },
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({
    status: mockAuthStatus,
    email: 'alex@company.com',
    error: null,
    accountGeneration: 0,
    signIn: vi.fn(),
    cancelSignIn: vi.fn(),
    signOut: vi.fn(),
  }),
}));

vi.mock('@/pages/DashboardPage', () => ({
  DashboardPage: () => <div>Dashboard content</div>,
}));

import { App } from '@/App';
import { AppShell } from '@/components/layout/AppShell';
import { LoginPage } from '@/pages/LoginPage';

afterEach(() => {
  cleanup();
  toasterPropsSpy.mockClear();
});

describe('System Toaster and shared shell layout', () => {
  it('renders Toaster with theme="system" in both signed-out and signed-in states', async () => {
    mockAuthStatus = 'signed-out';
    const { rerender } = render(
      <MemoryRouter>
        <App />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Employee Timesheet')).toBeTruthy();
    expect(screen.getAllByTestId('sonner-toaster')).toHaveLength(1);
    expect(toasterPropsSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        position: 'top-right',
        theme: 'system',
        richColors: true,
        closeButton: true,
      }),
    );

    mockAuthStatus = 'signed-in';
    rerender(
      <MemoryRouter initialEntries={['/']}>
        <App />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Dashboard content')).toBeTruthy();
    expect(screen.getAllByTestId('sonner-toaster')).toHaveLength(1);
    expect(toasterPropsSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        position: 'top-right',
        theme: 'system',
        richColors: true,
        closeButton: true,
      }),
    );
  });

  it('aligns AppShell main container with Header horizontal padding and enables mobile header wrapping', () => {
    mockAuthStatus = 'signed-in';
    render(
      <MemoryRouter initialEntries={['/']}>
        <AppShell>
          <div>Child content</div>
        </AppShell>
      </MemoryRouter>,
    );

    const main = screen.getByRole('main');
    expect(main.className).toContain('max-w-6xl');
    expect(main.className).toContain('mx-auto');
    expect(main.className).toContain('px-4');
    expect(main.className).toContain('sm:px-6');
    expect(main.className).toContain('py-6');

    const header = screen.getByRole('banner');
    const headerInner = header.firstElementChild as HTMLElement;
    expect(headerInner.className).toContain('max-w-6xl');
    expect(headerInner.className).toContain('mx-auto');
    expect(headerInner.className).toContain('px-4');
    expect(headerInner.className).toContain('sm:px-6');
    expect(headerInner.className).toContain('flex-wrap');

    const nav = screen.getByRole('navigation', { name: 'Primary' });
    expect(nav.className).toContain('order-3');
    expect(nav.className).toContain('sm:order-none');
    expect(nav.className).toContain('w-full');
    expect(nav.className).toContain('sm:w-auto');
  });

  it('adds horizontal padding to LoginPage outer main container', () => {
    mockAuthStatus = 'signed-out';
    render(<LoginPage />);

    const main = screen.getByRole('main');
    expect(main.className).toContain('px-4');
  });
});
