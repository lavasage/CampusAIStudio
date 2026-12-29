import { COPY, formatCopy } from '@campus-ai/shared';

export type RosterRowErrorCode =
  | 'EMPTY'
  | 'TOO_MANY_ROWS'
  | 'FORMAT'
  | 'INVALID_STUDENT_NUMBER'
  | 'EMPTY_NAME'
  | 'NAME_TOO_LONG'
  | 'DUPLICATE_IN_FILE'
  | 'ALREADY_IN_SPACE';

export interface RosterRowError {
  line: number;
  code: RosterRowErrorCode;
  message: string;
}

export interface ParsedRosterRow {
  line: number;
  studentNumber: string;
  name: string;
}

export interface RosterValidationResult {
  rows: ParsedRosterRow[];
  errors: RosterRowError[];
}

const HEADER_RE = /^(?:\u5b66\u53f7[,\uff0c]\u59d3\u540d|studentNumber,name)$/;
const STUDENT_NUMBER_RE = /^[A-Za-z0-9_-]{2,24}$/;
const TWO_COLUMNS_RE =
  /^\s*(?:"([^"]*)"|([^,\uff0c"]*))\s*[,\uff0c]\s*(?:"((?:[^"]|"")*)"|([^",\uff0c]*))\s*$/;
const MAX_BATCH_SIZE = 100;

export function validateRosterCsv(
  rawCsv: string,
  existingNumbers: ReadonlySet<string> = new Set(),
): RosterValidationResult {
  const errCopy = COPY.campus.rosterErrors;
  const cleaned = rawCsv.replace(/^\uFEFF/, '');
  const rawLines = cleaned.split(/\r?\n/);

  // Trim leading and trailing blank lines while preserving 1-based line numbers.
  let start = 0;
  while (start < rawLines.length && !rawLines[start]?.trim()) start++;
  let end = rawLines.length - 1;
  while (end >= start && !rawLines[end]?.trim()) end--;

  if (start > end) {
    return {
      rows: [],
      errors: [{ line: 1, code: 'EMPTY', message: errCopy.EMPTY }],
    };
  }

  const firstLine = rawLines[start]?.trim() ?? '';
  if (HEADER_RE.test(firstLine)) start++;

  const rows: ParsedRosterRow[] = [];
  const errors: RosterRowError[] = [];
  const seen = new Map<string, number>();

  for (let i = start; i <= end; i++) {
    const line = i + 1;
    const content = rawLines[i] ?? '';
    const match = TWO_COLUMNS_RE.exec(content);
    if (!match) {
      errors.push({
        line,
        code: 'FORMAT',
        message: formatCopy(COPY.campus.rosterLine, { line, detail: errCopy.FORMAT }),
      });
      continue;
    }

    const studentNumber = (match[1] ?? match[2] ?? '').trim();
    const name = (match[3] ?? match[4] ?? '').replaceAll('""', '"').trim();

    if (!STUDENT_NUMBER_RE.test(studentNumber)) {
      errors.push({
        line,
        code: 'INVALID_STUDENT_NUMBER',
        message: formatCopy(COPY.campus.rosterLine, {
          line,
          detail: formatCopy(errCopy.INVALID_STUDENT_NUMBER, { value: studentNumber || '-' }),
        }),
      });
      continue;
    }

    if (!name) {
      errors.push({
        line,
        code: 'EMPTY_NAME',
        message: formatCopy(COPY.campus.rosterLine, { line, detail: errCopy.EMPTY_NAME }),
      });
      continue;
    }

    if (name.length > 25) {
      errors.push({
        line,
        code: 'NAME_TOO_LONG',
        message: formatCopy(COPY.campus.rosterLine, { line, detail: errCopy.NAME_TOO_LONG }),
      });
      continue;
    }

    const firstSeen = seen.get(studentNumber);
    if (firstSeen !== undefined) {
      errors.push({
        line,
        code: 'DUPLICATE_IN_FILE',
        message: formatCopy(COPY.campus.rosterLine, {
          line,
          detail: formatCopy(errCopy.DUPLICATE_IN_FILE, {
            value: studentNumber,
            firstLine: firstSeen,
          }),
        }),
      });
      continue;
    }

    seen.set(studentNumber, line);

    if (existingNumbers.has(studentNumber)) {
      errors.push({
        line,
        code: 'ALREADY_IN_SPACE',
        message: formatCopy(COPY.campus.rosterLine, {
          line,
          detail: formatCopy(errCopy.ALREADY_IN_SPACE, { value: studentNumber }),
        }),
      });
      continue;
    }

    rows.push({ line, studentNumber, name });
  }

  const totalDataLines = end - start + 1;
  if (totalDataLines <= 0) {
    errors.push({ line: 1, code: 'EMPTY', message: errCopy.EMPTY });
  } else if (totalDataLines > MAX_BATCH_SIZE) {
    errors.unshift({
      line: start + 1,
      code: 'TOO_MANY_ROWS',
      message: formatCopy(errCopy.TOO_MANY_ROWS, { count: totalDataLines }),
    });
  }

  return { rows, errors };
}
