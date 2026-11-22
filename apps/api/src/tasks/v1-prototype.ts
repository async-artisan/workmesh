import {
  matchesPrototypeBasis,
  PROTOTYPE_MEDIA_TYPE,
  prototypeBasisOf,
  sha256Bytes,
  verifyPrototypeBundle,
  WorkmeshError,
  type PrototypeArchive,
  type PrototypeBasis,
  type PrototypeEvidence,
} from '@workmesh/shared';
import type { ContextSnapshot, Prisma } from '../../../node_modules/.prisma/workmesh-v1-client';
import { normalizeAcceptance } from '../knowledge/v1-publication-policy';

type Snapshot = Pick<
  ContextSnapshot,
  'id' | 'manifest' | 'projectId' | 'requirementId' | 'requirementGeneration'
>;
type ArtifactBytes = {
  kind: string;
  storage: string;
  mediaType: string;
  byteLength: number;
  sha256: string;
  bodyBytes: Uint8Array | null;
};

export async function readBoundPrototype(
  snapshot: Snapshot,
  artifact: ArtifactBytes,
): Promise<PrototypeEvidence | null> {
  const bytes = artifact.bodyBytes;
  if (
    artifact.kind !== 'DESIGN' ||
    artifact.storage !== 'HOSTED' ||
    artifact.mediaType !== PROTOTYPE_MEDIA_TYPE ||
    !bytes ||
    bytes.length !== artifact.byteLength ||
    (await sha256Bytes(bytes)) !== artifact.sha256
  )
    return null;
  const verified = await verifyPrototypeBundle(bytes);
  if (
    !verified ||
    !matchesPrototypeBasis(verified, prototypeBasisOf(snapshot.id, snapshot.manifest))
  )
    return null;
  const { bytes: _bytes, ...evidence } = verified;
  return evidence;
}

export async function prototypeKnowledgeBaseId(
  tx: Prisma.TransactionClient,
  projectId: string,
  snapshotId: string,
): Promise<string | null> {
  const snapshot = await tx.contextSnapshot.findFirst({
    where: { id: snapshotId, projectId },
    select: { manifest: true, requirementId: true },
  });
  const basis = prototypeBasisOf(snapshotId, snapshot?.manifest);
  if (!snapshot || !basis) return null;
  const revision = await tx.documentRevision.findFirst({
    where: boundPrdWhere({ ...snapshot, projectId }, basis),
    select: { document: { select: { knowledgeBaseId: true } } },
  });
  return revision?.document.knowledgeBaseId ?? null;
}

function boundPrdWhere(
  snapshot: Pick<Snapshot, 'projectId' | 'requirementId'>,
  basis: PrototypeBasis,
): Prisma.DocumentRevisionWhereInput {
  return {
    id: basis.prdRevisionId,
    projectId: snapshot.projectId,
    sha256: basis.prdSha256,
    document: { requirementId: snapshot.requirementId, kind: 'PRD' },
  };
}

export async function isCurrentPrototypeBasis(
  tx: Prisma.TransactionClient,
  snapshot: Snapshot,
  basis: PrototypeBasis,
): Promise<boolean> {
  const publishedDocument = {
    requirementId: snapshot.requirementId,
    archivedAt: null,
    knowledgeBase: { archivedAt: null },
  };
  const current = await tx.requirement.findFirst({
    where: {
      id: snapshot.requirementId,
      projectId: snapshot.projectId,
      generation: snapshot.requirementGeneration,
      currentPrdRevisionId: basis.prdRevisionId,
      currentPrdRevision: {
        projectId: snapshot.projectId,
        sha256: basis.prdSha256,
        document: {
          ...publishedDocument,
          kind: 'PRD',
          currentPublishedRevisionId: basis.prdRevisionId,
        },
      },
    },
    select: {
      currentPrdRevision: { select: { basisUnderstandingRevisionId: true } },
      currentUnderstandingRevision: {
        select: {
          id: true,
          projectId: true,
          document: {
            select: {
              requirementId: true,
              kind: true,
              archivedAt: true,
              currentPublishedRevisionId: true,
              knowledgeBase: { select: { archivedAt: true } },
            },
          },
        },
      },
    },
  });
  const understanding = current?.currentUnderstandingRevision;
  return (
    !!understanding &&
    understanding.id === current.currentPrdRevision?.basisUnderstandingRevisionId &&
    understanding.projectId === snapshot.projectId &&
    understanding.document.requirementId === snapshot.requirementId &&
    understanding.document.kind === 'UNDERSTANDING' &&
    !understanding.document.archivedAt &&
    !understanding.document.knowledgeBase.archivedAt &&
    understanding.document.currentPublishedRevisionId === understanding.id
  );
}

/** Archive reads the immutable set/snapshot; current applicability is not an approval. */
export async function readPrototypeArchive(
  tx: Prisma.TransactionClient,
  projectId: string,
  setId: string,
): Promise<(PrototypeArchive & { knowledgeBaseId: string }) | null> {
  const set = await tx.artifactSet.findFirst({
    where: { id: setId, projectId },
    select: {
      snapshotId: true,
      manifestDigest: true,
      taskId: true,
      taskGeneration: true,
      workflowDefinitionRevisionId: true,
      task: {
        select: {
          generation: true,
          currentSnapshotId: true,
          currentArtifactSetId: true,
          workStatus: true,
          instance: {
            select: { retiredAt: true, requirementId: true, definitionRevisionId: true },
          },
        },
      },
      artifacts: {
        where: { kind: 'DESIGN', mediaType: PROTOTYPE_MEDIA_TYPE },
        take: 2,
        select: {
          id: true,
          kind: true,
          mediaType: true,
          storage: true,
          sha256: true,
          byteLength: true,
          bodyBytes: true,
        },
      },
    },
  });
  if (!set || set.artifacts.length !== 1) return null;
  const artifact = set.artifacts[0]!;
  const snapshot = await tx.contextSnapshot.findFirst({
    where: {
      id: set.snapshotId,
      projectId,
      taskId: set.taskId,
      taskGeneration: set.taskGeneration,
      workflowDefinitionRevisionId: set.workflowDefinitionRevisionId,
      manifestDigest: set.manifestDigest,
    },
  });
  if (!snapshot) return null;
  const evidence = await readBoundPrototype(snapshot, artifact);
  if (!evidence) return null;
  const prd = await tx.documentRevision.findFirst({
    where: {
      ...boundPrdWhere(snapshot, evidence),
      publications: { some: { projectId, kind: 'PUBLISH' } },
    },
    select: { acceptance: true, document: { select: { id: true, knowledgeBaseId: true } } },
  });
  if (!prd) return null;
  let prdAcceptance: PrototypeArchive['prdAcceptance'] = null;
  try {
    prdAcceptance = normalizeAcceptance(prd.acceptance);
  } catch (error) {
    if (!(error instanceof WorkmeshError)) throw error;
  }
  const task = set.task;
  const current =
    task.currentArtifactSetId === setId &&
    task.currentSnapshotId === snapshot.id &&
    task.generation === set.taskGeneration &&
    task.workStatus === 'ACTIVE' &&
    !task.instance.retiredAt &&
    task.instance.requirementId === snapshot.requirementId &&
    task.instance.definitionRevisionId === snapshot.workflowDefinitionRevisionId &&
    (await isCurrentPrototypeBasis(tx, snapshot, evidence));
  return {
    ...evidence,
    artifactId: artifact.id,
    prdDocumentId: prd.document.id,
    prdAcceptance,
    knowledgeBaseId: prd.document.knowledgeBaseId,
    applicability: current ? 'CURRENT' : 'HISTORICAL',
  };
}
