import React, { useRef, useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModalDialog } from '../ModalDialog';

function ensureDialogPolyfill(): {
  showModalSpy: ReturnType<typeof vi.fn>;
  closeSpy: ReturnType<typeof vi.fn>;
} {
  const showModalSpy = vi.fn(function (this: HTMLDialogElement) {
    if (this.open) {
      throw new DOMException('Dialog is already open', 'InvalidStateError');
    }
    this.setAttribute('open', '');
  });
  const closeSpy = vi.fn(function (this: HTMLDialogElement) {
    this.removeAttribute('open');
  });

  HTMLDialogElement.prototype.showModal = showModalSpy;
  HTMLDialogElement.prototype.close = closeSpy;
  return { showModalSpy, closeSpy };
}

function Harness({ initialOpen = false }: { initialOpen?: boolean }) {
  const [open, setOpen] = useState(initialOpen);
  const inputRef = useRef<HTMLInputElement>(null);

  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        Open Dialog
      </button>
      <ModalDialog
        open={open}
        onClose={() => setOpen(false)}
        labelledBy="test-dialog-title"
        initialFocusRef={inputRef}
      >
        <h2 id="test-dialog-title">Test Dialog</h2>
        <input ref={inputRef} aria-label="Dialog Input" />
        <button type="button" onClick={() => setOpen(false)}>
          Close Inside
        </button>
      </ModalDialog>
    </div>
  );
}

describe('ModalDialog', () => {
  let showModalSpy: ReturnType<typeof vi.fn>;
  let closeSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    ({ showModalSpy, closeSpy } = ensureDialogPolyfill());
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('opens with showModal, focuses initialFocusRef, and restores focus to trigger on close under StrictMode', () => {
    render(
      <React.StrictMode>
        <Harness />
      </React.StrictMode>,
    );

    const trigger = screen.getByRole('button', { name: 'Open Dialog' });
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);

    const dialog = screen.getByRole('dialog', { name: 'Test Dialog' }) as HTMLDialogElement;
    expect(dialog.open).toBe(true);
    expect(showModalSpy).toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByLabelText('Dialog Input'));

    fireEvent.click(screen.getByRole('button', { name: 'Close Inside' }));
    expect(dialog.open).toBe(false);
    expect(closeSpy).toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
  });

  it('does not throw InvalidStateError when mounted open under StrictMode', () => {
    expect(() =>
      render(
        <React.StrictMode>
          <Harness initialOpen />
        </React.StrictMode>,
      ),
    ).not.toThrow();

    const dialog = screen.getByRole('dialog', { name: 'Test Dialog' }) as HTMLDialogElement;
    expect(dialog.open).toBe(true);
  });

  it('closes via native cancel event (Escape) from any child control and restores focus', () => {
    render(<Harness />);

    const trigger = screen.getByRole('button', { name: 'Open Dialog' });
    trigger.focus();
    fireEvent.click(trigger);

    const closeBtn = screen.getByRole('button', { name: 'Close Inside' });
    closeBtn.focus();
    expect(document.activeElement).toBe(closeBtn);

    const dialog = screen.getByRole('dialog', { name: 'Test Dialog' }) as HTMLDialogElement;
    const cancelEvent = new Event('cancel', { cancelable: true });
    fireEvent(dialog, cancelEvent);

    expect(cancelEvent.defaultPrevented).toBe(true);
    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(trigger);
  });

  it('closes on backdrop click (mousedown directly on <dialog>) but ignores clicks inside content', () => {
    render(<Harness />);

    fireEvent.click(screen.getByRole('button', { name: 'Open Dialog' }));
    const dialog = screen.getByRole('dialog', { name: 'Test Dialog' }) as HTMLDialogElement;

    // Clicking inside the dialog content does not close it
    fireEvent.mouseDown(screen.getByText('Test Dialog'));
    expect(dialog.open).toBe(true);

    // Clicking the backdrop (target === dialog) closes it
    fireEvent.mouseDown(dialog);
    expect(dialog.open).toBe(false);
  });
});
