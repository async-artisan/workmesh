import { V1_ERROR_CODES, WorkmeshError, type ClarificationMutationResult } from '@workmesh/shared';
import type { Prisma } from '../../../node_modules/.prisma/workmesh-v1-client';

type Tx = Prisma.TransactionClient;
type RecoveryIssue = Exclude<ClarificationMutationResult['restoration'], 'UNCHANGED' | 'RESUMED'>;

export const CLARIFICATION_TASK = {
  instance: {
    select: {
      definitionRevisionId: true,
      retiredAt: true,
      workStatus: true,
      requirement: {
        select: {
          id: true,
          generation: true,
          currentUnderstandingRevisionId: true,
          currentPrdRevisionId: true,
          workStatus: true,
        },
      },
    },
  },
} satisfies Prisma.TaskInclude;
export type ClarificationTask = Prisma.TaskGetPayload<{ include: typeof CLARIFICATION_TASK }>;

function blockingClarificationsOf(task: ClarificationTask) {
  return {
    projectId: task.projectId,
    taskId: task.id,
    taskGeneration: task.generation,
    blocksTask: true,
  } satisfies Prisma.ClarificationWhereInput;
}

function isActiveWorkflow(task: ClarificationTask) {
  return (
    !task.instance.retiredAt &&
    task.instance.workStatus === 'ACTIVE' &&
    task.instance.requirement.workStatus === 'ACTIVE'
  );
}

export function canClarifyTask(task: ClarificationTask) {
  return (
    isActiveWorkflow(task) &&
    (task.executionStatus === 'OPEN' || task.executionStatus === 'IN_PROGRESS')
  );
}

export async function clarificationStepOf(tx: Tx, task: ClarificationTask) {
  const revisionId = task.instance.definitionRevisionId;
  if (!revisionId) return null;
  const revision = await tx.workflowRevision.findFirst({
    where: { id: revisionId, projectId: task.projectId },
    select: { definition: true },
  });
  const steps = (revision?.definition as { steps?: unknown } | null)?.steps;
  const step = Array.isArray(steps)
    ? steps.find((entry) => entry && typeof entry === 'object' && entry.key === task.stepKey)
    : null;
  if (
    !step ||
    !Array.isArray(step.deps) ||
    step.deps.some((dep: unknown) => typeof dep !== 'string')
  )
    return null;
  return { deps: step.deps as string[], baselinePolicy: step.baselinePolicy as unknown };
}

export async function isCurrentClarificationSnapshot(
  tx: Tx,
  task: ClarificationTask,
  id: string,
  claimId?: string,
) {
  if (!task.instance.definitionRevisionId) return false;
  return Boolean(
    await tx.contextSnapshot.findFirst({
      where: {
        id,
        projectId: task.projectId,
        taskId: task.id,
        taskGeneration: task.generation,
        requirementId: task.instance.requirement.id,
        requirementGeneration: task.instance.requirement.generation,
        workflowDefinitionRevisionId: task.instance.definitionRevisionId,
        ...(claimId ? { claimId } : {}),
      },
      select: { id: true },
    }),
  );
}

async function hasPublishedBaseline(tx: Tx, task: ClarificationTask) {
  const {
    id: requirementId,
    currentUnderstandingRevisionId,
    currentPrdRevisionId,
  } = task.instance.requirement;
  if (!currentUnderstandingRevisionId || !currentPrdRevisionId) return false;
  const revisions = await tx.documentRevision.findMany({
    where: {
      projectId: task.projectId,
      id: { in: [currentUnderstandingRevisionId, currentPrdRevisionId] },
      document: { requirementId, archivedAt: null, knowledgeBase: { archivedAt: null } },
    },
    select: {
      id: true,
      basisUnderstandingRevisionId: true,
      document: { select: { kind: true, currentPublishedRevisionId: true } },
    },
  });
  return (
    revisions.some(
      (revision) =>
        revision.id === currentUnderstandingRevisionId &&
        revision.document.currentPublishedRevisionId === revision.id &&
        revision.document.kind === 'UNDERSTANDING',
    ) &&
    revisions.some(
      (revision) =>
        revision.id === currentPrdRevisionId &&
        revision.document.currentPublishedRevisionId === revision.id &&
        revision.document.kind === 'PRD' &&
        revision.basisUnderstandingRevisionId === currentUnderstandingRevisionId,
    )
  );
}

export async function clarificationRecoveryIssue(
  tx: Tx,
  task: ClarificationTask,
): Promise<RecoveryIssue | null> {
  if (!isActiveWorkflow(task)) return 'OTHER_BLOCK';
  const scope = blockingClarificationsOf(task);
  if (
    await tx.clarification.findFirst({
      where: { ...scope, status: { not: 'CONFIRMED' } },
      select: { id: true },
    })
  )
    return 'PENDING';
  const stale = await tx.clarification.findFirst({
    where: {
      ...scope,
      OR: [
        { requirementGeneration: { not: task.instance.requirement.generation } },
        {
          snapshotId: {
            not: null,
            ...(task.currentSnapshotId ? { notIn: [task.currentSnapshotId] } : {}),
          },
        },
      ],
    },
    select: { id: true },
  });
  if (
    stale ||
    (task.currentSnapshotId &&
      !(await isCurrentClarificationSnapshot(tx, task, task.currentSnapshotId)))
  )
    return 'BASELINE_STALE';
  const step = await clarificationStepOf(tx, task);
  if (!step || (step.baselinePolicy === 'PUBLISHED_PRD' && !(await hasPublishedBaseline(tx, task))))
    return 'BASELINE_STALE';
  if (step.deps.length) {
    const completed = await tx.task.count({
      where: {
        projectId: task.projectId,
        workflowInstanceId: task.workflowInstanceId,
        stepKey: { in: step.deps },
        executionStatus: 'DONE',
        workStatus: 'ACTIVE',
      },
    });
    if (completed !== step.deps.length) return 'DEPENDENCIES';
  }
  return null;
}

const recoveryErrors = {
  PENDING: 'TASK_CLARIFICATION_PENDING',
  OTHER_BLOCK: 'TASK_CLARIFICATION_UNAVAILABLE',
  BASELINE_STALE: 'BASELINE_STALE',
  DEPENDENCIES: 'TASK_DEPENDENCIES_NOT_DONE',
} satisfies Record<RecoveryIssue, string>;

export async function assertClarificationCanResume(tx: Tx, task: ClarificationTask) {
  // Check the generation, not the block pointer: a manual pause clears the pointer.
  if (
    !(await tx.clarification.findFirst({
      where: blockingClarificationsOf(task),
      select: { id: true },
    }))
  )
    return;
  const issue = await clarificationRecoveryIssue(tx, task);
  if (issue)
    throw new WorkmeshError(
      issue === 'BASELINE_STALE' ? V1_ERROR_CODES.BASELINE_STALE : V1_ERROR_CODES.RESOURCE_CONFLICT,
      recoveryErrors[issue],
      { taskId: task.id },
      409,
    );
}
