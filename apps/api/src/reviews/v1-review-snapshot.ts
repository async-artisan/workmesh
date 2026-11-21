import { workflowStepDisplayNameOf } from '@workmesh/shared';
import type { Prisma } from '../../../node_modules/.prisma/workmesh-v1-client';
import type { V1ReviewSnapshot } from './v1-review.repository';

export const REVIEW_SNAPSHOT_INCLUDE = {
  approvalSlots: true,
  decisions: {
    select: {
      id: true,
      approvalSlotId: true,
      decision: true,
      subjectDigest: true,
      comment: true,
      createdByStampId: true,
      createdAt: true,
      createdByStamp: { select: { user: { select: { id: true, email: true } } } },
    },
  },
  task: {
    select: {
      stepKey: true,
      role: { select: { id: true, key: true, title: true } },
      instance: {
        select: {
          definitionRevisionId: true,
          requirement: { select: { id: true, code: true, title: true } },
        },
      },
    },
  },
  documentRevision: {
    select: {
      id: true,
      title: true,
      sha256: true,
      document: {
        select: {
          id: true,
          projectId: true,
          knowledgeBaseId: true,
          requirementId: true,
          version: true,
          currentPublishedRevisionId: true,
        },
      },
    },
  },
} satisfies Prisma.ReviewRequestInclude;

type ReviewSnapshotRow = Prisma.ReviewRequestGetPayload<{
  include: typeof REVIEW_SNAPSHOT_INCLUDE;
}>;

export function toSnapshot(
  review: ReviewSnapshotRow,
  requirementById?: ReadonlyMap<string, { id: string; code: string; title: string }>,
): V1ReviewSnapshot {
  const document = review.documentRevision?.document ?? null;
  const requirement =
    review.task?.instance.requirement ??
    (document?.requirementId ? requirementById?.get(document.requirementId) : null) ??
    null;
  return {
    id: review.id,
    projectId: review.projectId,
    kind: review.kind as V1ReviewSnapshot['kind'],
    status: review.status as V1ReviewSnapshot['status'],
    version: review.version,
    subjectDigest: review.subjectDigest,
    documentRevisionId: review.documentRevisionId,
    artifactSetId: review.artifactSetId,
    taskId: review.taskId,
    slots: review.approvalSlots.map((slot) => ({
      id: slot.id,
      slotKey: slot.slotKey,
      kind: slot.kind,
      requiredRoleId: slot.requiredRoleId,
      requiredUserId: slot.requiredUserId ?? '',
      sourceSlotBindingId: slot.sourceSlotBindingId,
    })),
    decisions: review.decisions.map((decision) => ({
      id: decision.id,
      approvalSlotId: decision.approvalSlotId,
      decision: decision.decision as V1ReviewSnapshot['decisions'][number]['decision'],
      subjectDigest: decision.subjectDigest,
      comment: decision.comment,
      createdById: decision.createdByStampId ?? '',
      createdAt: decision.createdAt,
      actor: decision.createdByStamp?.user ?? null,
    })),
    requirement,
    subjectLabel: review.documentRevision?.title ?? review.task?.stepKey ?? null,
    stepDisplayName: null,
    role: review.task?.role ?? null,
    subject:
      document && review.documentRevision
        ? {
            documentId: document.id,
            knowledgeBaseId: document.knowledgeBaseId,
            documentVersion: document.version,
            currentPublishedRevisionId: document.currentPublishedRevisionId,
            revisionId: review.documentRevision.id,
            revisionDigest: review.documentRevision.sha256,
          }
        : null,
  };
}

export async function readReviewSnapshot(
  db: Pick<Prisma.TransactionClient, 'reviewRequest' | 'workflowRevision'>,
  reviewId: string,
): Promise<V1ReviewSnapshot | null> {
  const review = await db.reviewRequest.findUnique({
    where: { id: reviewId },
    include: REVIEW_SNAPSHOT_INCLUDE,
  });
  if (!review) return null;

  const snapshot = toSnapshot(review);
  if (review.task?.instance.definitionRevisionId) {
    const revision = await db.workflowRevision.findFirst({
      where: { id: review.task.instance.definitionRevisionId, projectId: review.projectId },
      select: { definition: true },
    });
    snapshot.stepDisplayName = workflowStepDisplayNameOf(revision?.definition, review.task.stepKey);
  }
  return snapshot;
}
