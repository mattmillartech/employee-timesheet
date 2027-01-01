import {
  useEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { X } from 'lucide-react';

export type UseModalFormOptions = {
  open: boolean;
  onClose: () => void;
  resetKey?: unknown;
};

export type UseModalFormResult = {
  inputRef: RefObject<HTMLInputElement | null>;
  submitting: boolean;
  error: string | null;
  submit: (canSubmit: boolean, action: () => Promise<void>) => Promise<void>;
  onKeyDown: (onEnter: () => void) => (e: KeyboardEvent<HTMLInputElement>) => void;
};

// eslint-disable-next-line react-refresh/only-export-components
export function useModalForm({
  open,
  onClose,
  resetKey,
}: UseModalFormOptions): UseModalFormResult {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setSubmitting(false);
    const timer = window.setTimeout(() => inputRef.current?.focus(), 50);
    return () => window.clearTimeout(timer);
  }, [open, resetKey]);

  const submit = async (canSubmit: boolean, action: () => Promise<void>): Promise<void> => {
    if (!canSubmit || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await action();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  };

  const onKeyDown =
    (onEnter: () => void) =>
    (e: KeyboardEvent<HTMLInputElement>): void => {
      if (e.key === 'Enter') {
        e.preventDefault();
        onEnter();
      } else if (e.key === 'Escape') {
        onClose();
      }
    };

  return { inputRef, submitting, error, submit, onKeyDown };
}

export type FormModalProps = {
  open: boolean;
  titleId: string;
  title: string;
  description: string;
  error: string | null;
  errorTitle: string;
  canSubmit: boolean;
  submitting: boolean;
  submitLabel: string;
  submittingLabel: string;
  onClose: () => void;
  onSubmit: () => void;
  children: ReactNode;
};

export function FormModal({
  open,
  titleId,
  title,
  description,
  error,
  errorTitle,
  canSubmit,
  submitting,
  submitLabel,
  submittingLabel,
  onClose,
  onSubmit,
  children,
}: FormModalProps): JSX.Element | null {
  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/40 backdrop-blur-sm p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-md rounded-xl border border-border bg-surface shadow-lg p-6 space-y-4">
        <header className="flex items-start justify-between">
          <div>
            <h2 id={titleId} className="text-lg font-semibold">
              {title}
            </h2>
            <p className="text-sm text-muted">{description}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="p-1 rounded hover:bg-surface-2"
          >
            <X className="w-4 h-4" aria-hidden />
          </button>
        </header>

        {children}

        {error ? (
          <div className="rounded-md border border-danger/40 bg-danger/10 p-3 text-sm">
            <p className="font-medium text-danger">{errorTitle}</p>
            <p className="mt-1 text-fg/80 break-words">{error}</p>
          </div>
        ) : null}

        <footer className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-border bg-surface-2 px-3 py-2 text-sm hover:bg-border"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onSubmit}
            disabled={!canSubmit}
            className="rounded-md bg-primary text-primary-fg px-4 py-2 text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {submitting ? submittingLabel : submitLabel}
          </button>
        </footer>
      </div>
    </div>
  );
}
