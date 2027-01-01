import type { JSX } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorBoundary, RouteErrorBoundary } from '../ErrorBoundary';

function ExplodingComponent({ shouldThrow }: { shouldThrow: boolean }): JSX.Element {
  if (shouldThrow) {
    throw new Error('Boom during render');
  }
  return <div>Recovered view</div>;
}

describe('ErrorBoundary', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('catches render errors and renders fallback with Reload view and Open Settings', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    render(
      <ErrorBoundary>
        <ExplodingComponent shouldThrow />
      </ErrorBoundary>,
    );

    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.getByText('Something went wrong')).toBeTruthy();
    expect(screen.getByText('Boom during render')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Reload view/i })).toBeTruthy();
    expect(screen.getByRole('link', { name: /Open Settings/i }).getAttribute('href')).toBe(
      '/settings',
    );
  });

  it('RouteErrorBoundary navigates to /settings via React Router and clears the error', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    render(
      <MemoryRouter initialEntries={['/']}>
        <RouteErrorBoundary>
          <Routes>
            <Route path="/" element={<ExplodingComponent shouldThrow />} />
            <Route path="/settings" element={<div>Settings route loaded</div>} />
          </Routes>
        </RouteErrorBoundary>
      </MemoryRouter>,
    );

    expect(screen.getByText('Something went wrong')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Open Settings/i }));
    expect(screen.getByText('Settings route loaded')).toBeTruthy();
  });
});
