import { GradeSubmissionSchema, type SubmissionViewSchema } from '@campus-ai/shared';

type Submission = ReturnType<typeof SubmissionViewSchema.parse>;
type Row = Pick<Submission, 'id' | 'review' | 'reviewVersion'>;
type Grade = NonNullable<Row['review']>;
export type ReviewEdit = { version: number; score: string; comment: string; recommended: boolean };
type ReviewSync =
  | { kind: 'forbidden' }
  | { kind: 'stale' }
  | { kind: 'ready' }
  | { kind: 'conflict'; version: number; remote: Grade };

// A refresh can only retain grades for rows still visible in the authorized response.
export function mergeGrades<T extends { submissions: Row[] }>(known: T[], fresh: T[]): T[] {
  const prior = new Map(known.flatMap((s) => s.submissions.map((w) => [w.id, w] as const)));
  return fresh.map((space) => ({
    ...space,
    submissions: space.submissions.map((row) => {
      const old = prior.get(row.id);
      return old && (old.reviewVersion ?? 0) > (row.reviewVersion ?? 0)
        ? { ...row, reviewVersion: old.reviewVersion, review: old.review }
        : row;
    }),
  }));
}

export function syncReview(version: number, row: Row | undefined): ReviewSync {
  if (!row) return { kind: 'forbidden' };
  const next = row.reviewVersion ?? 0;
  if (next === version) return { kind: 'ready' };
  if (next < version || !row.review) return { kind: 'stale' };
  return { kind: 'conflict', version: next, remote: row.review };
}

// Rebase onto the displayed revision only. Neither choice submits a grade.
export function decideReview(
  { version, remote }: Extract<ReviewSync, { kind: 'conflict' }>,
  choice: 'useLatest' | 'keepEdit',
  edit: ReviewEdit,
) {
  switch (choice) {
    case 'useLatest':
      return {
        kind: 'clean' as const,
        edit: {
          version,
          score: String(remote.score),
          comment: remote.comment,
          recommended: remote.recommended,
        },
      };
    case 'keepEdit':
      return { kind: 'dirty' as const, edit: { ...edit, version } };
  }
}

export function prepareReview(sent: ReviewEdit) {
  const body = GradeSubmissionSchema.parse({
    score: sent.score.trim() ? Number(sent.score) : NaN,
    comment: sent.comment,
    recommended: sent.recommended,
    expectedVersion: sent.version,
  });
  return { sent, body };
}

// Advance on POST acknowledgement, before the list request can fail or return stale data.
export function acknowledgeReview(
  { sent, body }: ReturnType<typeof prepareReview>,
  reviewerId: string,
) {
  const { score, comment, recommended } = body;
  return {
    reviewVersion: sent.version + 1,
    review: { reviewerId, score, comment, recommended },
  };
}

export function finishReview(sent: ReviewEdit, now: ReviewEdit, refreshed: boolean) {
  if (
    now.score !== sent.score ||
    now.comment !== sent.comment ||
    now.recommended !== sent.recommended
  )
    return {
      kind: 'dirty' as const,
      edit: { ...now, version: sent.version + 1 },
      reconcile: refreshed,
    };
  return { kind: 'saved' as const, refreshed };
}
