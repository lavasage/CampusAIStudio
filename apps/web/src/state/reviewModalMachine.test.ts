import { describe, expect, it } from 'vitest';
import {
  acknowledgeReview,
  decideReview,
  finishReview,
  mergeGrades,
  prepareReview,
  syncReview,
} from './reviewModalMachine.js';

const edit = { version: 2, score: '80', comment: ' local ', recommended: true };
const remote = { reviewerId: 'peer', score: 65, comment: 'peer', recommended: false };
const row = { id: 'a', review: remote, reviewVersion: 3 };

describe('T01 review synchronization', () => {
  it.each([
    [0, { id: 'a', review: null }, 'ready'],
    [2, undefined, 'forbidden'],
    [2, { ...row, reviewVersion: 1 }, 'stale'],
    [2, { ...row, reviewVersion: 2 }, 'ready'],
    [2, row, 'conflict'],
    [2, { ...row, review: null }, 'stale'],
  ] as const)('compares v%i against %o', (version, latest, expected) => {
    expect(syncReview(version, latest).kind).toBe(expected);
  });

  it.each(['useLatest', 'keepEdit'] as const)(
    '%s rebases only to the displayed revision',
    (choice) => {
      const sync = syncReview(edit.version, row);
      if (sync.kind !== 'conflict') throw Error('Expected a concurrent review');
      const result = decideReview(sync, choice, edit);
      expect(result).toEqual(
        choice === 'useLatest'
          ? {
              kind: 'clean',
              edit: { version: 3, score: '65', comment: 'peer', recommended: false },
            }
          : { kind: 'dirty', edit: { ...edit, version: 3 } },
      );
      expect(prepareReview(result.edit).body.expectedVersion).toBe(3);
      expect(syncReview(result.edit.version, { ...row, reviewVersion: 4 }).kind).toBe('conflict');
      expect(edit.version).toBe(2);
      expect(row.reviewVersion).toBe(3);
    },
  );

  it.each(['', '   ', '-1', '1.5', '101'])('rejects invalid score %s before dispatch', (score) => {
    expect(() => prepareReview({ ...edit, score })).toThrow();
  });
});

describe('T04 acknowledged review and later edits', () => {
  it.each([true, false])(
    'keeps post-submit edits after refresh success=%s (including 503)',
    (refreshed) => {
      const submission = prepareReview(edit);
      const accepted = acknowledgeReview(submission, 'teacher');
      expect(accepted).toEqual({
        reviewVersion: 3,
        review: { reviewerId: 'teacher', score: 80, comment: 'local', recommended: true },
      });
      expect(finishReview(edit, { ...edit, version: 3 }, refreshed)).toEqual({
        kind: 'saved',
        refreshed,
      });
      for (const change of [{ score: '90' }, { comment: 'later' }, { recommended: false }]) {
        const now = { ...edit, ...change };
        const result = finishReview(edit, now, refreshed);
        expect(result).toEqual({
          kind: 'dirty',
          edit: { ...now, version: 3 },
          reconcile: refreshed,
        });
        if (result.kind !== 'dirty') throw Error('Expected later edits');
        expect(syncReview(result.edit.version, { id: 'a', ...accepted }).kind).toBe('ready');
        expect(syncReview(result.edit.version, { ...row, reviewVersion: 2 }).kind).toBe('stale');
      }
    },
  );

  it.each([2, 3, 4])('retains only authorized rows and never regresses on v%i', (reviewVersion) => {
    const accepted = { id: 'a', ...acknowledgeReview(prepareReview(edit), 'teacher') };
    const known = [{ submissions: [accepted, { ...accepted, id: 'revoked' }] }];
    const fresh = [{ submissions: [{ ...row, reviewVersion }] }];
    expect(mergeGrades(known, fresh)).toEqual(
      reviewVersion < 3 ? [{ submissions: [accepted] }] : fresh,
    );
    expect(fresh[0]?.submissions[0]?.reviewVersion).toBe(reviewVersion);
  });
});
