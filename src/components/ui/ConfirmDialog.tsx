import { useId, useRef, type JSX, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { ModalDialog } from './ModalDialog';

export type ConfirmDialogProps = {
  open: boolean;
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  confirmBusy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  children?: ReactNode;
};

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  confirmBusy = false,
  onConfirm,
  onCancel,
  children,
}: ConfirmDialogProps): JSX.Element {
  const id = useId();
  const titleId = `${id}-title`;
  const descriptionId = `${id}-description`;
  const cancelRef = useRef<HTMLButtonElement>(null);

  return (
    <ModalDialog
      open={open}
      onClose={onCancel}
      labelledBy={titleId}
      describedBy={descriptionId}
      initialFocusRef={cancelRef}
    >
      <header className="flex items-start justify-between gap-3">
        <div>
          <h2 id={titleId} className="text-lg font-semibold">
            {title}
          </h2>
          <p id={descriptionId} className="mt-1 text-sm text-muted">
            {description}
          </p>
        </div>
        <button
          type="button"
          onClick={onCancel}
          aria-label="Close"
          className="p-1 rounded hover:bg-surface-2 shrink-0"
        >
          <X className="w-4 h-4" aria-hidden />
        </button>
      </header>

      {children}

      <footer className="flex justify-end gap-2 pt-2">
        <button
          ref={cancelRef}
          type="button"
          onClick={onCancel}
          className="rounded-md border border-border bg-surface-2 px-3 py-2 text-sm hover:bg-border"
        >
          {cancelLabel}
        </button>
        <button
          type="button"
          onClick={onConfirm}
          disabled={confirmBusy}
          className="rounded-md bg-primary text-primary-fg px-4 py-2 text-sm font-medium hover:opacity-95 disabled:opacity-50 disabled:cursor-not-allowed transition-opacity"
        >
          {confirmLabel}
        </button>
      </footer>
    </ModalDialog>
  );
}
