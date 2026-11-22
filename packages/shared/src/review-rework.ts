import type { QualityBundle } from './quality';

type Acceptance = QualityBundle['acceptance'][number];

export type ReviewReworkContext = {
  reviewId: string;
  subjectDigest: string;
  previousReviewId: string;
  previousGeneration: number;
  currentGeneration: number;
  requests: Array<{ slotKey: string; comment: string | null }>;
  responses: Array<{ id: string; title: string; excerpt: string }>;
  moreResponses: boolean;
  unresolvedCount: number;
  changedArtifactKinds: string[] | null;
  acceptanceChanges: Array<{
    key: string;
    before: Acceptance | null;
    after: Acceptance | null;
  }> | null;
};

export function diffReviewAcceptance(before: Acceptance[], after: Acceptance[]) {
  const previous = new Map(before.map((item) => [item.key, item]));
  const current = new Map(after.map((item) => [item.key, item]));
  return [...new Set([...previous.keys(), ...current.keys()])].sort().flatMap((key) => {
    const left = previous.get(key) ?? null;
    const right = current.get(key) ?? null;
    return left?.text === right?.text && left?.verification === right?.verification
      ? []
      : [{ key, before: left, after: right }];
  });
}
