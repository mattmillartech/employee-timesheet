import { createRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { TimeInput } from '@/components/entry/TimeInput';
import { formatForDisplay } from '@/lib/timeUtils';

afterEach(() => {
  cleanup();
});

describe('TimeInput', () => {
  describe('12h display mode', () => {
    it.each(['00:00', '00:30', '07:00', '12:00', '15:30', '22:00', '23:45'])(
      'focusing and blurring "%s" without edits triggers zero onCommit calls',
      (storedValue) => {
        const onCommit = vi.fn();
        render(
          <TimeInput
            value={storedValue}
            displayMode="12h"
            ariaLabel="Start time"
            onCommit={onCommit}
          />,
        );

        const input = screen.getByLabelText('Start time') as HTMLInputElement;
        const expectedDisplay = formatForDisplay(storedValue, '12h');
        expect(input.value).toBe(expectedDisplay);

        fireEvent.focus(input);
        fireEvent.blur(input);

        expect(onCommit).not.toHaveBeenCalled();
        expect(input.value).toBe(expectedDisplay);
      },
    );

    it('focusing and pressing Enter without edits triggers zero onCommit calls', () => {
      const onCommit = vi.fn();
      const onEnter = vi.fn();
      render(
        <TimeInput
          value="22:00"
          displayMode="12h"
          ariaLabel="End time"
          onCommit={onCommit}
          onEnter={onEnter}
        />,
      );

      const input = screen.getByLabelText('End time') as HTMLInputElement;
      fireEvent.focus(input);
      fireEvent.keyDown(input, { key: 'Enter' });

      expect(onCommit).not.toHaveBeenCalled();
      expect(onEnter).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['7:00 AM', '07:00'],
      ['700am', '07:00'],
      ['3:30 p', '15:30'],
      ['10:00 PM', '22:00'],
      ['11:45 PM', '23:45'],
      ['12:30 AM', '00:30'],
    ])('preserves AM/PM during typing and commits "%s" as "%s"', (typed, expected24h) => {
      const onCommit = vi.fn();
      const onAutoComplete = vi.fn();
      render(
        <TimeInput
          value=""
          displayMode="12h"
          ariaLabel="Work time"
          onCommit={onCommit}
          onAutoComplete={onAutoComplete}
        />,
      );

      const input = screen.getByLabelText('Work time') as HTMLInputElement;
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: typed } });

      // AM/PM characters are preserved while editing, and no premature auto-complete fires.
      expect(input.value).toBe(typed);
      expect(onAutoComplete).not.toHaveBeenCalled();

      fireEvent.blur(input);

      expect(onCommit).toHaveBeenCalledTimes(1);
      expect(onCommit).toHaveBeenCalledWith(expected24h);
    });

    it('commits on Enter without double-committing on subsequent blur', () => {
      const onCommit = vi.fn();
      render(
        <TimeInput
          value="07:00"
          displayMode="12h"
          ariaLabel="Work time"
          onCommit={onCommit}
        />,
      );

      const input = screen.getByLabelText('Work time') as HTMLInputElement;
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: '11:45 PM' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      fireEvent.blur(input);

      expect(onCommit).toHaveBeenCalledTimes(1);
      expect(onCommit).toHaveBeenCalledWith('23:45');
    });

    it.each(['10:00', '0:30 AM', '13:00 PM', '7:60 AM'])(
      'reverts invalid/ambiguous 12h input "%s" to last committed value without committing',
      (invalidInput) => {
        const onCommit = vi.fn();
        render(
          <TimeInput
            value="22:00"
            displayMode="12h"
            ariaLabel="Work time"
            onCommit={onCommit}
          />,
        );

        const input = screen.getByLabelText('Work time') as HTMLInputElement;
        fireEvent.focus(input);
        fireEvent.change(input, { target: { value: invalidInput } });
        fireEvent.blur(input);

        expect(onCommit).not.toHaveBeenCalled();
        expect(input.value).toBe('10:00 PM');
      },
    );

    it('renders 12-hour placeholder and text inputMode', () => {
      render(
        <TimeInput
          value=""
          displayMode="12h"
          ariaLabel="Start time"
          onCommit={vi.fn()}
        />,
      );

      const input = screen.getByLabelText('Start time') as HTMLInputElement;
      expect(input.placeholder).toBe('h:mm AM');
      expect(input.getAttribute('inputmode')).toBe('text');
    });

    it('does not auto-advance when 4 digits are typed in 12h mode', () => {
      const onCommit = vi.fn();
      const onAutoComplete = vi.fn();
      render(
        <TimeInput
          value=""
          displayMode="12h"
          ariaLabel="Start time"
          onCommit={onCommit}
          onAutoComplete={onAutoComplete}
        />,
      );

      const input = screen.getByLabelText('Start time') as HTMLInputElement;
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: '1000' } });

      expect(input.value).toBe('1000');
      expect(onCommit).not.toHaveBeenCalled();
      expect(onAutoComplete).not.toHaveBeenCalled();
    });
  });

  describe('24h display mode', () => {
    it('renders HH:MM placeholder and numeric inputMode', () => {
      render(
        <TimeInput
          value=""
          displayMode="24h"
          ariaLabel="Start time"
          onCommit={vi.fn()}
        />,
      );

      const input = screen.getByLabelText('Start time') as HTMLInputElement;
      expect(input.placeholder).toBe('HH:MM');
      expect(input.getAttribute('inputmode')).toBe('numeric');
    });

    it('auto-formats 0700 to 07:00, commits 07:00, and triggers onAutoComplete', () => {
      const onCommit = vi.fn();
      const onAutoComplete = vi.fn();
      render(
        <TimeInput
          value=""
          displayMode="24h"
          ariaLabel="Start time"
          onCommit={onCommit}
          onAutoComplete={onAutoComplete}
        />,
      );

      const input = screen.getByLabelText('Start time') as HTMLInputElement;
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: '0' } });
      fireEvent.change(input, { target: { value: '07' } });
      fireEvent.change(input, { target: { value: '070' } });
      fireEvent.change(input, { target: { value: '0700' } });

      expect(input.value).toBe('07:00');
      expect(onCommit).toHaveBeenCalledTimes(1);
      expect(onCommit).toHaveBeenCalledWith('07:00');
      expect(onAutoComplete).toHaveBeenCalledTimes(1);

      // Subsequent blur from auto-advance does not double-commit.
      fireEvent.blur(input);
      expect(onCommit).toHaveBeenCalledTimes(1);
    });

    it('reverts on Escape without committing', () => {
      const onCommit = vi.fn();
      const onEscape = vi.fn();
      render(
        <TimeInput
          value="07:00"
          displayMode="24h"
          ariaLabel="Start time"
          onCommit={onCommit}
          onEscape={onEscape}
        />,
      );

      const input = screen.getByLabelText('Start time') as HTMLInputElement;
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: '09' } });
      fireEvent.keyDown(input, { key: 'Escape' });

      expect(onCommit).not.toHaveBeenCalled();
      expect(onEscape).toHaveBeenCalledTimes(1);
      expect(input.value).toBe('07:00');
    });
  });

  describe('ref forwarding', () => {
    it('forwards callback ref to the input element, supports .focus(), and clears on unmount', () => {
      const refCallback = vi.fn<(el: HTMLInputElement | null) => void>();
      const { unmount } = render(
        <TimeInput
          ref={refCallback}
          value="07:00"
          displayMode="24h"
          ariaLabel="Start time"
          onCommit={vi.fn()}
        />,
      );

      const input = screen.getByLabelText('Start time') as HTMLInputElement;
      expect(refCallback).toHaveBeenCalledTimes(1);
      expect(refCallback).toHaveBeenLastCalledWith(input);

      const receivedEl = refCallback.mock.calls[0]?.[0];
      expect(receivedEl).toBeInstanceOf(HTMLInputElement);
      receivedEl?.focus();
      expect(document.activeElement).toBe(input);

      unmount();
      expect(refCallback).toHaveBeenCalledTimes(2);
      expect(refCallback.mock.calls[1]?.[0]).toBeNull();
    });

    it('forwards object ref to the input element, supports .focus(), and clears on unmount', () => {
      const inputRef = createRef<HTMLInputElement>();
      const { unmount } = render(
        <TimeInput
          ref={inputRef}
          value="07:00"
          displayMode="24h"
          ariaLabel="End time"
          onCommit={vi.fn()}
        />,
      );

      const input = screen.getByLabelText('End time') as HTMLInputElement;
      expect(inputRef.current).toBe(input);
      expect(inputRef.current).toBeInstanceOf(HTMLInputElement);

      inputRef.current?.focus();
      expect(document.activeElement).toBe(input);

      unmount();
      expect(inputRef.current).toBeNull();
    });
  });
});
