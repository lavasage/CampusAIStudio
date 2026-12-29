import { describe, expect, it } from 'vitest';
import { validateRosterCsv } from './roster.js';

describe('roster CSV row-level validation', () => {
  it('parses valid rows with BOM, English or localized header, quotes and full-width comma', () => {
    const csv = '\uFEFFstudentNumber,name\r\nS2401,Alice\r\n"S2402"\uff0c"Bob ""B"""\r\n';
    const result = validateRosterCsv(csv);
    expect(result.errors).toEqual([]);
    expect(result.rows).toEqual([
      { line: 2, studentNumber: 'S2401', name: 'Alice' },
      { line: 3, studentNumber: 'S2402', name: 'Bob "B"' },
    ]);
  });

  it('skips localized header and preserves exact 1-based line numbers for errors', () => {
    const header = '\u5b66\u53f7,\u59d3\u540d';
    const csv = [
      header,
      'S2401,Alice',
      'badline',
      'X,ShortId',
      'S2403,   ',
      'S2404,' + 'A'.repeat(26),
      'S2401,DuplicateInCsv',
      'S2499,AlreadyEnrolled',
    ].join('\n');
    const result = validateRosterCsv(csv, new Set(['S2499']));
    expect(result.rows).toEqual([{ line: 2, studentNumber: 'S2401', name: 'Alice' }]);
    expect(result.errors.map((e) => [e.line, e.code])).toEqual([
      [3, 'FORMAT'],
      [4, 'INVALID_STUDENT_NUMBER'],
      [5, 'EMPTY_NAME'],
      [6, 'NAME_TOO_LONG'],
      [7, 'DUPLICATE_IN_FILE'],
      [8, 'ALREADY_IN_SPACE'],
    ]);
    for (const err of result.errors) {
      expect(err.message).toContain(String(err.line));
    }
  });

  it('rejects empty CSV and batches exceeding 100 rows', () => {
    const empty = validateRosterCsv('   \n  ');
    expect(empty.rows).toEqual([]);
    expect(empty.errors[0]?.code).toBe('EMPTY');

    const tooMany = Array.from({ length: 101 }, (_, i) => `S${2400 + i},Student${i}`).join('\n');
    const batch = validateRosterCsv(tooMany);
    expect(batch.errors.some((e) => e.code === 'TOO_MANY_ROWS')).toBe(true);
  });
});
