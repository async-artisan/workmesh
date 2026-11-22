import { describe, expect, it } from 'vitest';
import {
  codeEvidenceReviewReasons,
  findApprovedCodeEvidenceForHead,
  type ProvenanceReview,
} from './v1-code-evidence-provenance';

const HEAD = 'a'.repeat(40);

function review(id: string, patch: Partial<ProvenanceReview> = {}): ProvenanceReview {
  const createdAt = patch.createdAt ?? new Date('2026-11-01T00:00:00.000Z');
  return {
    id,
    repositoryId: 'repo-1',
    changeRequestId: 'change-1',
    headSha: HEAD,
    commitSha: HEAD,
    reviewerExternalId: 'reviewer-1',
    authorExternalId: 'author-1',
    reviewerKind: 'USER',
    state: 'APPROVED',
    submittedAt: createdAt,
    createdAt,
    receipt: { signatureValid: true, status: 'PROCESSED' },
    ...patch,
  };
}

async function* stream(rows: readonly ProvenanceReview[]): AsyncGenerator<ProvenanceReview> {
  for (const row of rows) yield row;
}

describe('findApprovedCodeEvidenceForHead', () => {
  it('retains only reviewer latest candidates while accepting a valid approval', async () => {
    const result = await findApprovedCodeEvidenceForHead(
      stream([
        review('old', { submittedAt: new Date('2026-10-31T00:00:00.000Z') }),
        review('target', { submittedAt: new Date('2026-11-01T00:00:00.000Z') }),
      ]),
      { repositoryId: 'repo-1', changeRequestId: 'change-1', headSha: HEAD },
    );
    expect(result?.id).toBe('target');
  });

  it('rejects an active latest changes-requested review from any reviewer', async () => {
    const result = await findApprovedCodeEvidenceForHead(
      stream([
        review('approved'),
        review('changes', {
          reviewerExternalId: 'reviewer-2',
          state: 'CHANGES_REQUESTED',
          submittedAt: new Date('2026-11-02T00:00:00.000Z'),
        }),
      ]),
      { repositoryId: 'repo-1', changeRequestId: 'change-1', headSha: HEAD },
    );
    expect(result).toBeNull();
  });

  it('rejects contradictory opinions with the same effective review time', async () => {
    const submittedAt = new Date('2026-11-02T00:00:00.000Z');
    const result = await findApprovedCodeEvidenceForHead(
      stream([
        review('approved', { submittedAt }),
        review('changes', { submittedAt, state: 'CHANGES_REQUESTED' }),
      ]),
      { repositoryId: 'repo-1', changeRequestId: 'change-1', headSha: HEAD },
    );
    expect(result).toBeNull();
  });

  it('matches the existing provenance rule across revocation and trust cases', async () => {
    const submittedAt = new Date('2026-11-02T00:00:00.000Z');
    const cases = [
      [
        review('approved'),
        review('revoked', {
          reviewerExternalId: 'reviewer-2',
          state: 'CHANGES_REQUESTED',
          submittedAt,
        }),
      ],
      [
        review('approved'),
        review('superseded', { headSha: 'b'.repeat(40), commitSha: 'b'.repeat(40), submittedAt }),
      ],
      [review('untrusted', { receipt: { signatureValid: false, status: 'PROCESSED' } })],
      [review('self-approved', { authorExternalId: 'reviewer-1' })],
      [
        review('older-approved', { createdAt: new Date('2026-11-01T00:00:00.000Z') }),
        review('newer-approved', {
          reviewerExternalId: 'reviewer-2',
          createdAt: new Date('2026-11-03T00:00:00.000Z'),
        }),
      ],
    ];

    for (const rows of cases) {
      const expected = [...rows]
        .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime())
        .find(
          (row) =>
            codeEvidenceReviewReasons(row, rows, { repositoryId: 'repo-1', headSha: HEAD })
              .length === 0,
        );
      const actual = await findApprovedCodeEvidenceForHead(stream(rows), {
        repositoryId: 'repo-1',
        changeRequestId: 'change-1',
        headSha: HEAD,
      });
      expect(actual?.id ?? null).toBe(expected?.id ?? null);
    }
  });
});
