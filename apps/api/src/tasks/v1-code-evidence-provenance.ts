export interface ProvenanceReview {
  id: string;
  repositoryId: string;
  changeRequestId: string;
  headSha: string;
  commitSha: string | null;
  reviewerExternalId: string;
  authorExternalId: string;
  reviewerKind: string;
  state: string;
  submittedAt: Date | null;
  createdAt: Date;
  receipt: { signatureValid: boolean; status: string } | null;
}

/** One provenance rule for preparation, consumption, final acceptance and read views. */
export function codeEvidenceReviewReasons(
  row: ProvenanceReview,
  reviews: readonly ProvenanceReview[],
  expected: { repositoryId: string; headSha: string },
): string[] {
  const related = reviews.filter(
    (item) =>
      item.repositoryId === row.repositoryId && item.changeRequestId === row.changeRequestId,
  );
  const latest = new Map<string, ProvenanceReview>();
  for (const item of [...related].sort(
    (a, b) =>
      (a.submittedAt ?? a.createdAt).getTime() - (b.submittedAt ?? b.createdAt).getTime() ||
      a.createdAt.getTime() - b.createdAt.getTime() ||
      a.id.localeCompare(b.id),
  ))
    latest.set(item.reviewerExternalId, item);
  const ambiguous = new Set<string>();
  const latestCandidates = related.filter((item) => {
    const last = latest.get(item.reviewerExternalId)!;
    return (
      (item.submittedAt ?? item.createdAt).getTime() ===
      (last.submittedAt ?? last.createdAt).getTime()
    );
  });
  for (const item of latestCandidates) {
    const last = latest.get(item.reviewerExternalId)!;
    if (
      item.state !== last.state ||
      item.commitSha !== last.commitSha ||
      item.headSha !== last.headSha ||
      item.reviewerKind !== last.reviewerKind
    )
      ambiguous.add(item.reviewerExternalId);
  }
  const reasons: string[] = [];
  if (!row.receipt?.signatureValid) reasons.push('TRUSTED_RECEIPT_MISSING');
  if (row.receipt?.status !== 'PROCESSED') reasons.push('DELIVERY_NOT_PROCESSED');
  if (row.state !== 'APPROVED') reasons.push('HUMAN_APPROVAL_REQUIRED');
  if (row.reviewerKind !== 'USER') reasons.push('BOT_REVIEW');
  if (
    !row.authorExternalId ||
    !row.reviewerExternalId ||
    row.authorExternalId === row.reviewerExternalId
  )
    reasons.push('OTHER_USER_APPROVAL_REQUIRED');
  if (
    row.repositoryId !== expected.repositoryId ||
    row.commitSha !== expected.headSha ||
    row.headSha !== expected.headSha
  )
    reasons.push('SHA_MISMATCH');
  if (
    latestCandidates.some(
      (item) =>
        item.reviewerKind === 'USER' &&
        item.authorExternalId !== item.reviewerExternalId &&
        item.state === 'CHANGES_REQUESTED',
    )
  )
    reasons.push('CHANGES_REQUESTED_ACTIVE');
  if (latest.get(row.reviewerExternalId)?.id !== row.id) reasons.push('SUPERSEDED_REVIEW');
  if (ambiguous.has(row.reviewerExternalId)) reasons.push('REVIEW_ORDER_AMBIGUOUS');
  return reasons;
}

type LatestReviewerReview<T extends ProvenanceReview> = {
  effectiveAt: number;
  winner: T;
  firstCandidate: T;
  ambiguous: boolean;
  hasActiveChangesRequested: boolean;
};

function sameReviewVersion(left: ProvenanceReview, right: ProvenanceReview): boolean {
  return (
    left.state === right.state &&
    left.commitSha === right.commitSha &&
    left.headSha === right.headSha &&
    left.reviewerKind === right.reviewerKind
  );
}

function isLaterReview(left: ProvenanceReview, right: ProvenanceReview): boolean {
  return (
    left.createdAt.getTime() > right.createdAt.getTime() ||
    (left.createdAt.getTime() === right.createdAt.getTime() && left.id.localeCompare(right.id) > 0)
  );
}

/** Stream review history once while retaining only the latest same-time candidates per reviewer. */
export async function findApprovedCodeEvidenceForHead<T extends ProvenanceReview>(
  reviews: AsyncIterable<T>,
  expected: { repositoryId: string; changeRequestId: string; headSha: string },
): Promise<T | null> {
  const latestByReviewer = new Map<string, LatestReviewerReview<T>>();
  for await (const review of reviews) {
    if (
      review.repositoryId !== expected.repositoryId ||
      review.changeRequestId !== expected.changeRequestId
    )
      continue;
    const effectiveAt = (review.submittedAt ?? review.createdAt).getTime();
    const current = latestByReviewer.get(review.reviewerExternalId);
    const hasActiveChangesRequested =
      review.reviewerKind === 'USER' &&
      review.authorExternalId !== review.reviewerExternalId &&
      review.state === 'CHANGES_REQUESTED';
    if (!current || effectiveAt > current.effectiveAt) {
      latestByReviewer.set(review.reviewerExternalId, {
        effectiveAt,
        winner: review,
        firstCandidate: review,
        ambiguous: false,
        hasActiveChangesRequested,
      });
      continue;
    }
    if (effectiveAt !== current.effectiveAt) continue;
    current.ambiguous ||= !sameReviewVersion(review, current.firstCandidate);
    current.hasActiveChangesRequested ||= hasActiveChangesRequested;
    if (isLaterReview(review, current.winner)) current.winner = review;
  }

  for (const latest of latestByReviewer.values()) if (latest.hasActiveChangesRequested) return null;

  let approved: T | null = null;
  for (const latest of latestByReviewer.values()) {
    const review = latest.winner;
    if (
      latest.ambiguous ||
      !review.receipt?.signatureValid ||
      review.receipt.status !== 'PROCESSED' ||
      review.state !== 'APPROVED' ||
      review.reviewerKind !== 'USER' ||
      !review.authorExternalId ||
      !review.reviewerExternalId ||
      review.authorExternalId === review.reviewerExternalId ||
      review.repositoryId !== expected.repositoryId ||
      review.commitSha !== expected.headSha ||
      review.headSha !== expected.headSha
    )
      continue;
    if (!approved || isLaterReview(review, approved)) approved = review;
  }
  return approved;
}
