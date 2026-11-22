import {
  diffReviewAcceptance,
  prototypeBasisOf,
  WorkmeshError,
  type Principal,
  type ReviewReworkContext,
} from '@workmesh/shared';
import type { Prisma } from '../../../node_modules/.prisma/workmesh-v1-client';
import type { V1AuthorizationService } from '../auth/v1-authorization';
import { V1AuthorizationPrismaRepository } from '../auth/v1-authorization.prisma-repository';
import {
  documentRevisionVisibilityPolicy,
  visibleDocumentRevisionWhere,
} from '../knowledge/v1-document-visibility';
import { normalizeAcceptance } from '../knowledge/v1-publication-policy';
import { readPrototypeArchive } from '../tasks/v1-prototype';

const SET_SELECT = {
  id: true,
  snapshotId: true,
  manifestDigest: true,
  workflowDefinitionRevisionId: true,
  artifacts: { select: { kind: true, mediaType: true, sha256: true, byteLength: true } },
} satisfies Prisma.ArtifactSetSelect;

type SetRow = Prisma.ArtifactSetGetPayload<{ select: typeof SET_SELECT }>;
type Tx = Prisma.TransactionClient;
const acceptanceKinds = ['TASK_ACCEPTANCE', 'RELEASE_ACCEPTANCE'];

function artifactDiff(previous: SetRow, current: SetRow) {
  const signature = (set: SetRow, kind: string) =>
    set.artifacts
      .filter((item) => item.kind === kind)
      .map(({ mediaType, sha256, byteLength }) => JSON.stringify([mediaType, sha256, byteLength]))
      .sort()
      .join('\n');
  return [...new Set([...previous.artifacts, ...current.artifacts].map((item) => item.kind))]
    .filter((kind) => signature(previous, kind) !== signature(current, kind))
    .sort();
}

async function acceptanceOf(
  tx: Tx,
  authorization: V1AuthorizationService,
  principal: Principal,
  projectId: string,
  taskId: string,
  generation: number,
  set: SetRow,
) {
  const snapshot = await tx.contextSnapshot.findFirst({
    where: {
      id: set.snapshotId,
      projectId,
      taskId,
      taskGeneration: generation,
      workflowDefinitionRevisionId: set.workflowDefinitionRevisionId,
      manifestDigest: set.manifestDigest,
    },
    select: { id: true, requirementId: true, manifest: true },
  });
  const basis = snapshot && prototypeBasisOf(snapshot.id, snapshot.manifest);
  if (!basis || !snapshot) return null;
  const revision = await tx.documentRevision.findFirst({
    where: {
      id: basis.prdRevisionId,
      projectId,
      sha256: basis.prdSha256,
      document: { requirementId: snapshot.requirementId, kind: 'PRD' },
    },
    select: {
      id: true,
      acceptance: true,
      document: {
        select: {
          id: true,
          projectId: true,
          knowledgeBaseId: true,
          currentPublishedRevisionId: true,
        },
      },
    },
  });
  if (!revision) return null;
  const access = await authorization.resolveKnowledgeAccess(
    principal,
    revision.document.knowledgeBaseId,
    V1AuthorizationPrismaRepository.forTransaction(tx),
  );
  if (!access.canRead || access.projectId !== projectId) return null;
  const visible = await tx.documentRevision.findFirst({
    where: {
      ...visibleDocumentRevisionWhere(
        revision.document,
        documentRevisionVisibilityPolicy(principal, access),
      ),
      id: revision.id,
    },
    select: { id: true },
  });
  if (!visible) {
    // Only an already-authorized, verified prototype archive can disclose its exact historic criteria.
    const archive = await readPrototypeArchive(tx, projectId, set.id);
    return archive?.prdRevisionId === revision.id &&
      archive.knowledgeBaseId === revision.document.knowledgeBaseId
      ? archive.prdAcceptance
      : null;
  }
  try {
    return normalizeAcceptance(revision.acceptance);
  } catch (error) {
    if (!(error instanceof WorkmeshError)) throw error;
    return null;
  }
}

export async function readReviewReworkContext(
  tx: Tx,
  authorization: V1AuthorizationService,
  principal: Principal,
  projectId: string,
  reviewId: string,
): Promise<ReviewReworkContext | null> {
  const current = await tx.reviewRequest.findFirst({
    where: { id: reviewId, projectId, kind: { in: acceptanceKinds }, documentRevisionId: null },
    select: {
      taskId: true,
      taskGeneration: true,
      artifactSetId: true,
      subjectDigest: true,
      createdAt: true,
    },
  });
  if (
    !current?.taskId ||
    !current.artifactSetId ||
    !current.taskGeneration ||
    current.taskGeneration < 2
  )
    return null;
  const { taskId, taskGeneration, artifactSetId } = current;
  const decisionWhere = { decision: 'CHANGES_REQUESTED', revocation: null } as const;
  const previous = await tx.reviewRequest.findFirst({
    where: {
      projectId,
      taskId,
      taskGeneration: { lt: taskGeneration },
      kind: { in: acceptanceKinds },
      documentRevisionId: null,
      artifactSetId: { not: null },
      createdAt: { lte: current.createdAt },
    },
    orderBy: [{ taskGeneration: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
    select: {
      id: true,
      taskGeneration: true,
      status: true,
      artifactSetId: true,
      decisions: {
        where: decisionWhere,
        orderBy: { createdAt: 'asc' },
        select: { comment: true, approvalSlot: { select: { slotKey: true } } },
      },
    },
  });
  if (
    !previous?.artifactSetId ||
    !previous.taskGeneration ||
    previous.status !== 'CHANGES_REQUESTED' ||
    !previous.decisions.length
  )
    return null;
  // Reopening and claiming each advance the generation; adjacency is between deliveries.
  const previousGeneration = previous.taskGeneration;

  const priorDiscussion = { projectId, reviewRequestId: previous.id };
  const [oldSet, newSet, entries, unresolvedCount] = await Promise.all([
    tx.artifactSet.findFirst({
      where: { id: previous.artifactSetId, projectId, taskId, taskGeneration: previousGeneration },
      select: SET_SELECT,
    }),
    tx.artifactSet.findFirst({
      where: { id: artifactSetId, projectId, taskId, taskGeneration },
      select: SET_SELECT,
    }),
    tx.reviewDiscussionEntry.findMany({
      where: {
        projectId,
        addressedInReviewId: reviewId,
        discussion: priorDiscussion,
        kind: 'REPLY',
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 21,
      select: { id: true, body: true, discussion: { select: { title: true } } },
    }),
    tx.reviewDiscussion.count({ where: { ...priorDiscussion, resolved: false } }),
  ]);
  const [before, after] =
    oldSet && newSet
      ? await Promise.all([
          acceptanceOf(tx, authorization, principal, projectId, taskId, previousGeneration, oldSet),
          acceptanceOf(tx, authorization, principal, projectId, taskId, taskGeneration, newSet),
        ])
      : [null, null];
  return {
    reviewId,
    subjectDigest: current.subjectDigest,
    previousReviewId: previous.id,
    previousGeneration,
    currentGeneration: taskGeneration,
    requests: previous.decisions.map((decision) => ({
      slotKey: decision.approvalSlot.slotKey,
      comment: decision.comment,
    })),
    responses: entries.slice(0, 20).map(({ id, body, discussion }) => ({
      id,
      title: discussion.title,
      excerpt: body.length > 600 ? `${body.slice(0, 600)}…` : body,
    })),
    moreResponses: entries.length > 20,
    unresolvedCount,
    acceptanceChanges: before && after ? diffReviewAcceptance(before, after) : null,
    changedArtifactKinds: oldSet && newSet ? artifactDiff(oldSet, newSet) : null,
  };
}
