import { describe, expect, it, vi } from 'vitest';
import { V1GithubEvidencePrismaRepository } from './v1-github-evidence.prisma-repository';
import type { PrismaService } from '../prisma/prisma.service';

function evidence(
  id: string,
  reviewerExternalId: string,
  createdAt: Date,
  headSha = 'a'.repeat(40),
) {
  return {
    id,
    projectId: 'project-1',
    repositoryId: 'repo-1',
    changeRequestId: 'change-1',
    headSha,
    authorExternalId: 'author-1',
    reviewerExternalId,
    reviewerKind: 'USER',
    state: 'APPROVED',
    commitSha: headSha,
    submittedAt: createdAt,
    reviewExternalId: `review-${id}`,
    artifactSetId: null,
    evidenceFingerprint: id.padEnd(64, '0'),
    preparedSecretHash: null,
    preparedExpiresAt: null,
    preparedEvidenceId: null,
    ticketGeneration: null,
    receiptId: 'receipt-1',
    createdAt,
    receipt: {
      projectId: 'project-1',
      source: 'GITHUB',
      signatureValid: true,
      status: 'PROCESSED',
    },
  };
}

describe('V1GithubEvidencePrismaRepository approved evidence lookup', () => {
  it('continues past the first 1000 reviews to find a valid current-head approval', async () => {
    const firstPage = Array.from({ length: 1000 }, (_, index) =>
      evidence(
        `old-${index}`,
        `old-reviewer-${index}`,
        new Date(2026, 0, 2, 0, index),
        'b'.repeat(40),
      ),
    );
    const target = evidence('target', 'reviewer-1', new Date(2026, 0, 1));
    const findMany = vi.fn().mockResolvedValueOnce(firstPage).mockResolvedValueOnce([target]);
    const tx = { codeReviewEvidence: { findMany } };
    const transaction = vi.fn(
      async (operation: (client: typeof tx) => Promise<unknown>, _options?: unknown) =>
        operation(tx),
    );
    const repository = new V1GithubEvidencePrismaRepository({
      $transaction: transaction,
    } as unknown as PrismaService);

    const result = await repository.findApprovedEvidenceForHead(
      'project-1',
      'repo-1',
      'change-1',
      'a'.repeat(40),
    );

    expect(result?.id).toBe('target');
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(transaction.mock.calls[0]?.[1]).toEqual({ isolationLevel: 'RepeatableRead' });
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(findMany.mock.calls[1][0]).toMatchObject({
      skip: 1,
      cursor: { id: 'old-999' },
      take: 1000,
    });
  });
});
