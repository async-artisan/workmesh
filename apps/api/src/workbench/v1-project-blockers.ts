import {
  workflowStepDisplayNameOf,
  type ProjectBlocker,
  type ProjectBlockerPage,
} from '@workmesh/shared';
import type { Prisma } from '../../../node_modules/.prisma/workmesh-v1-client';
import { collectDownstreamStepKeys } from '../reviews/v1-review-policy';
import { dependencyCounts } from './v1-dependency-impact';

const LIMIT = 50;
const ACCEPTANCE_KINDS = ['TASK_ACCEPTANCE', 'RELEASE_ACCEPTANCE'];

export async function readProjectBlockers(
  tx: Prisma.TransactionClient,
  projectId: string,
  cursor?: string,
): Promise<ProjectBlockerPage> {
  const roots = await tx.task.findMany({
    where: {
      projectId,
      ...(cursor ? { id: { gt: cursor } } : {}),
      instance: {
        retiredAt: null,
        workStatus: { not: 'CANCELLED' },
        requirement: { workStatus: { not: 'CANCELLED' } },
      },
      OR: [
        { workStatus: { in: ['BLOCKED', 'PAUSED'] }, executionStatus: { not: 'DONE' } },
        { executionStatus: 'REVIEW_PENDING', workStatus: 'ACTIVE' },
      ],
    },
    select: {
      id: true,
      stepKey: true,
      workflowInstanceId: true,
      generation: true,
      executionStatus: true,
      workStatus: true,
      currentArtifactSetId: true,
      clarificationBlockId: true,
      responsibleUser: { select: { email: true } },
      instance: {
        select: {
          definitionRevisionId: true,
          requirement: { select: { code: true, title: true, generation: true } },
        },
      },
    },
    orderBy: { id: 'asc' },
    take: LIMIT + 1,
  });
  const page = roots.slice(0, LIMIT);
  const instances = [...new Set(page.map((task) => task.workflowInstanceId))];
  const revisions = [
    ...new Set(
      page.flatMap((task) =>
        task.instance.definitionRevisionId ? [task.instance.definitionRevisionId] : [],
      ),
    ),
  ];
  const clarificationIds = page.flatMap((task) =>
    task.clarificationBlockId ? [task.clarificationBlockId] : [],
  );
  const reviewSubjects = page.flatMap((task) =>
    task.currentArtifactSetId && task.workStatus !== 'PAUSED'
      ? [
          {
            taskId: task.id,
            taskGeneration: task.generation,
            artifactSetId: task.currentArtifactSetId,
            status: task.workStatus === 'BLOCKED' ? ('REJECTED' as const) : ('OPEN' as const),
          },
        ]
      : [],
  );
  const [tasks, definitions, clarifications, reviews] = await Promise.all([
    instances.length
      ? tx.task.findMany({
          where: { projectId, workflowInstanceId: { in: instances } },
          select: {
            id: true,
            stepKey: true,
            executionStatus: true,
            workStatus: true,
            currentClaimId: true,
            workflowInstanceId: true,
          },
        })
      : [],
    revisions.length
      ? tx.workflowRevision.findMany({
          where: { projectId, id: { in: revisions } },
          select: { id: true, definition: true },
        })
      : [],
    clarificationIds.length
      ? tx.clarification.findMany({
          where: { projectId, id: { in: clarificationIds }, blocksTask: true },
          select: {
            id: true,
            taskId: true,
            taskGeneration: true,
            requirementGeneration: true,
            createdAt: true,
            status: true,
          },
        })
      : [],
    reviewSubjects.length
      ? tx.reviewRequest.findMany({
          where: {
            projectId,
            documentRevisionId: null,
            kind: { in: ACCEPTANCE_KINDS },
            OR: reviewSubjects,
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: {
            id: true,
            taskId: true,
            createdAt: true,
            status: true,
            decisions: {
              where: { decision: 'REJECT', revocation: null },
              select: { createdAt: true },
              take: 1,
              orderBy: { createdAt: 'desc' },
            },
            approvalSlots: {
              where: { decisions: { none: {} } },
              select: {
                slotKey: true,
                requiredUser: {
                  select: {
                    email: true,
                    isActive: true,
                    projects: {
                      where: { projectId, revokedAt: null },
                      select: { userId: true },
                      take: 1,
                    },
                  },
                },
                requiredRole: { select: { title: true, isActive: true } },
              },
              orderBy: { slotKey: 'asc' },
            },
          },
        })
      : [],
  ]);
  const tasksByInstance = new Map<string, typeof tasks>();
  for (const task of tasks) {
    const group = tasksByInstance.get(task.workflowInstanceId) ?? [];
    group.push(task);
    tasksByInstance.set(task.workflowInstanceId, group);
  }
  const definitionsById = new Map(
    definitions.map((definition) => [definition.id, definition.definition]),
  );
  const clarificationsById = new Map(
    clarifications.map((clarification) => [clarification.id, clarification]),
  );
  const items = page.map((task): ProjectBlocker => {
    const requirement = task.instance.requirement;
    const candidate = task.clarificationBlockId
      ? clarificationsById.get(task.clarificationBlockId)
      : null;
    const clarification =
      task.workStatus === 'BLOCKED' &&
      candidate?.taskId === task.id &&
      candidate.taskGeneration === task.generation &&
      candidate.requirementGeneration === requirement.generation
        ? candidate
        : null;
    const review = reviews.find((item) => item.taskId === task.id);
    const reject = review?.status === 'REJECTED' ? review.decisions[0] : null;
    const pending = review?.status === 'OPEN' ? review : null;
    const reason =
      task.workStatus === 'PAUSED'
        ? 'PAUSED'
        : clarification
          ? clarification.status === 'CONFIRMED'
            ? 'CLARIFICATION_CONFIRMED'
            : 'CLARIFICATION_PENDING'
          : reject
            ? 'REJECTED'
            : task.workStatus === 'BLOCKED'
              ? 'BLOCKED'
              : pending
                ? 'REVIEW_PENDING'
                : 'REVIEW_UNAVAILABLE';
    const definition = definitionsById.get(task.instance.definitionRevisionId ?? '');
    const instanceTasks = tasksByInstance.get(task.workflowInstanceId) ?? [];
    const impact = dependencyCounts(definition, instanceTasks, [task.id], false);
    const steps = impact ? new Set(collectDownstreamStepKeys(definition, task.stepKey)) : null;
    const stepName = (stepKey: string) => workflowStepDisplayNameOf(definition, stepKey) ?? stepKey;
    return {
      taskId: task.id,
      step: stepName(task.stepKey),
      responsibleUser: task.responsibleUser.email,
      requirement: { code: requirement.code, title: requirement.title },
      reason,
      targetId: clarification?.id ?? pending?.id ?? (reject ? review!.id : null),
      since:
        (clarification?.createdAt ?? pending?.createdAt ?? reject?.createdAt)?.toISOString() ??
        null,
      waitingSlots: (pending?.approvalSlots ?? []).map((slot) => ({
        key: slot.slotKey,
        assignee:
          slot.requiredUser?.isActive && slot.requiredUser.projects.length
            ? slot.requiredUser.email
            : null,
        role: slot.requiredRole?.isActive ? slot.requiredRole.title : null,
      })),
      downstream:
        impact && steps
          ? {
              total: impact.blocking,
              examples: instanceTasks
                .filter(
                  (node) =>
                    steps.has(node.stepKey) &&
                    node.executionStatus !== 'DONE' &&
                    node.workStatus !== 'CANCELLED',
                )
                .sort((left, right) => left.stepKey.localeCompare(right.stepKey))
                .slice(0, 5)
                .map((node) => ({ taskId: node.id, step: stepName(node.stepKey) })),
            }
          : null,
    };
  });
  return {
    projectId,
    items,
    checkedAt: new Date().toISOString(),
    nextCursor: roots.length > LIMIT ? page[LIMIT - 1].id : null,
  };
}
