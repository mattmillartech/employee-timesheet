import { describe, expect, it } from 'vitest';
import {
  autoFormat4Digit,
  calculateHours,
  formatForDisplay,
  isOvernightSlot,
  isZeroDurationSlot,
  normalizeStoredTime,
  normalizeTimeInput,
  parse12HourTime,
} from '@/lib/timeUtils';

describe('timeUtils', () => {
  describe('parse12HourTime & normalizeTimeInput (12h mode)', () => {
    it.each([
      ['7:00 AM', '07:00'],
      ['07:00 AM', '07:00'],
      ['700am', '07:00'],
      ['0700am', '07:00'],
      ['3:30 p', '15:30'],
      ['3:30 PM', '15:30'],
      ['330pm', '15:30'],
      ['10:00 PM', '22:00'],
      ['1000pm', '22:00'],
      ['11:45 PM', '23:45'],
      ['1145pm', '23:45'],
      ['12:30 AM', '00:30'],
      ['1230am', '00:30'],
      ['12:00 AM', '00:00'],
      ['12:00 PM', '12:00'],
      ['12:30 PM', '12:30'],
      ['7:05 a.m.', '07:05'],
      ['9:15 p.m.', '21:15'],
      ['  8:00 am  ', '08:00'],
    ])('parses "%s" as "%s"', (input, expected) => {
      expect(parse12HourTime(input)).toBe(expected);
      expect(normalizeTimeInput(input, '12h')).toBe(expected);
    });

    it.each([
      '',
      '   ',
      '7:00',
      '10:00',
      '12:30',
      '2460',
      '0:30 AM',
      '00:30 AM',
      '13:00 PM',
      '13:00 AM',
      '23:45 PM',
      '7:60 AM',
      '7:5 AM',
      '7:00 XM',
      '7:00 AM PM',
      '12345 AM',
      'abc',
    ])('rejects invalid or ambiguous 12h input "%s"', (input) => {
      expect(parse12HourTime(input)).toBeNull();
      expect(normalizeTimeInput(input, '12h')).toBeNull();
    });

    it.each([
      ['0700', '07:00'],
      ['1230', '12:30'],
      ['1500', '15:00'],
    ])('reads four digits "%s" as 24-hour time in 12h mode', (input, expected) => {
      expect(normalizeTimeInput(input, '12h')).toBe(expected);
    });

    it('round-trips formatted 12h display strings back to exact 24h values', () => {
      const samples = ['00:00', '00:30', '07:00', '12:00', '15:30', '22:00', '23:45'];
      for (const hhmm of samples) {
        const displayed = formatForDisplay(hhmm, '12h');
        expect(normalizeTimeInput(displayed, '12h')).toBe(hhmm);
      }
    });
  });

  describe('normalizeTimeInput (24h mode)', () => {
    it.each([
      ['0700', '07:00'],
      ['07:00', '07:00'],
      ['0000', '00:00'],
      ['00:30', '00:30'],
      ['1530', '15:30'],
      ['22:00', '22:00'],
      ['2345', '23:45'],
      ['23:59', '23:59'],
    ])('normalizes "%s" to "%s"', (input, expected) => {
      expect(normalizeTimeInput(input, '24h')).toBe(expected);
      expect(normalizeTimeInput(input)).toBe(expected);
    });

    it.each(['', '7', '07', '070', '24:00', '2500', '12:60', 'abc'])(
      'rejects invalid 24h input "%s"',
      (input) => {
        expect(normalizeTimeInput(input, '24h')).toBeNull();
      },
    );
  });

  describe('autoFormat4Digit', () => {
    it('formats partial and full 4-digit inputs', () => {
      expect(autoFormat4Digit('')).toBe('');
      expect(autoFormat4Digit('0')).toBe('0');
      expect(autoFormat4Digit('07')).toBe('07');
      expect(autoFormat4Digit('070')).toBe('07:0');
      expect(autoFormat4Digit('0700')).toBe('07:00');
    });
  });

  describe('normalizeStoredTime alignment', () => {
    it('matches 12h parsing rules for stored AM/PM values', () => {
      expect(normalizeStoredTime('12:00 AM')).toBe('00:00');
      expect(normalizeStoredTime('12:30 AM')).toBe('00:30');
      expect(normalizeStoredTime('7:00 AM')).toBe('07:00');
      expect(normalizeStoredTime('12:00 PM')).toBe('12:00');
      expect(normalizeStoredTime('3:30 PM')).toBe('15:30');
      expect(normalizeStoredTime('10:00 PM')).toBe('22:00');
      expect(normalizeStoredTime('11:45 PM')).toBe('23:45');
      expect(normalizeStoredTime('0:30 AM')).toBe('0:30 AM');
      expect(normalizeStoredTime('13:00 PM')).toBe('13:00 PM');
    });
  });

  describe('overnight, zero-duration, and calculateHours', () => {
    it('detects overnight slots when end is earlier than start', () => {
      expect(isOvernightSlot('22:00', '06:00')).toBe(true);
      expect(isOvernightSlot('23:30', '00:15')).toBe(true);
      expect(isOvernightSlot('07:00', '15:00')).toBe(false);
      expect(isOvernightSlot('09:00', '09:00')).toBe(false);
      expect(isOvernightSlot('', '06:00')).toBe(false);
      expect(isOvernightSlot('22:00', '')).toBe(false);
    });

    it('detects zero-duration slots when start and end are identical valid HH:MM', () => {
      expect(isZeroDurationSlot('09:00', '09:00')).toBe(true);
      expect(isZeroDurationSlot('00:00', '00:00')).toBe(true);
      expect(isZeroDurationSlot('07:00', '15:00')).toBe(false);
      expect(isZeroDurationSlot('22:00', '06:00')).toBe(false);
      expect(isZeroDurationSlot('', '')).toBe(false);
      expect(isZeroDurationSlot('invalid', 'invalid')).toBe(false);
    });

    it('preserves exact calculateHours results for normal, overnight, break, and equal-time slots', () => {
      expect(calculateHours('07:00', '15:00', 'work')).toBe(8);
      expect(calculateHours('22:00', '06:00', 'work')).toBe(8);
      expect(calculateHours('12:00', '12:30', 'break')).toBe(-0.5);
      expect(calculateHours('23:30', '00:30', 'break')).toBe(-1);
      expect(calculateHours('09:00', '09:00', 'work')).toBe(0);
      expect(calculateHours('09:00', '09:00', 'break')).toBe(-0);
    });
  });
});
