import { Injectable } from '@nestjs/common';
import {
  CLARIFICATION_TEXT_MAX_LENGTH,
  V1_ERROR_CODES,
  WorkmeshError,
  principalScopeKey,
  projectScopeKey,
  type ClarificationAnswer,
  type ClarificationMutationResult,
  type ClarificationPage,
  type ClarificationProposal,
  type ClarificationResponsePage,
  type ClarificationResponseView,
} from '@workmesh/shared';
import { Prisma } from '../../../node_modules/.prisma/workmesh-v1-client';
import { V1AuthorizationService } from '../auth/v1-authorization';
import { V1AuthorizationPrismaRepository } from '../auth/v1-authorization.prisma-repository';
import type { V1Principal } from '../auth/v1-policy';
import { assertReplayable, requestDigestOf } from '../common/v1-idempotency';
import { PrismaService } from '../prisma/prisma.service';
import {
  isSerializationOrDeadlockConflict,
  runWithSerializableRetry,
} from '../prisma/serializable-retry';
import {
  CLARIFICATION_TASK,
  canClarifyTask,
  clarificationRecoveryIssue,
  clarificationStepOf,
  isCurrentClarificationSnapshot,
  type ClarificationTask as Task,
} from './v1-clarification.policy';

type Tx = Prisma.TransactionClient;
type Change =
  | { kind: 'ASK'; input: ClarificationProposal }
  | { kind: 'ANSWER'; clarificationId: string; input: ClarificationAnswer };
export type ClarificationWriteContext = {
  method: string;
  route: string;
  key: string;
  now: Date;
};

const PAGE_SIZE = 20;
const ACTOR = { select: { kind: true, user: { select: { id: true, email: true } } } } as const;
const RESPONSE = { createdByStamp: ACTOR } satisfies Prisma.ClarificationResponseInclude;
function notFound(): never {
  throw new WorkmeshError(
    V1_ERROR_CODES.RESOURCE_NOT_FOUND,
    'CLARIFICATION_TARGET_NOT_FOUND',
    undefined,
    404,
  );
}
function conflict(message: string): never {
  throw new WorkmeshError(V1_ERROR_CODES.RESOURCE_CONFLICT, message, undefined, 409);
}
function staleVersion(message: string): never {
  throw new WorkmeshError(V1_ERROR_CODES.VERSION_CONFLICT, message, undefined, 409);
}
function forbidden(message: string): never {
  throw new WorkmeshError(V1_ERROR_CODES.FORBIDDEN, message, undefined, 403);
}
function invalid(message: string): never {
  throw new WorkmeshError(V1_ERROR_CODES.VALIDATION_FAILED, message, undefined, 422);
}
function authorOf(stamp: { kind: string; user: { id: string; email: string } }) {
  return { kind: stamp.kind, userId: stamp.user.id, label: stamp.user.email };
}
function responseOf(
  row: Prisma.ClarificationResponseGetPayload<{ include: typeof RESPONSE }>,
): ClarificationResponseView {
  const { id, version, decision, body } = row;
  return {
    id,
    version,
    decision,
    body,
    author: authorOf(row.createdByStamp),
    createdAt: row.createdAt.toISOString(),
  };
}
function isClarificationWriteConflict(error: unknown): boolean {
  if (isSerializationOrDeadlockConflict(error)) return true;
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002')
    return false;
  const target = error.meta?.target;
  return Array.isArray(target) && target.join(',') === 'projectScopeKey,principalScopeKey,key';
}

@Injectable()
export class V1ClarificationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authorization: V1AuthorizationService,
  ) {}

  list(
    principal: V1Principal,
    taskId: string,
    cursor?: string,
    focus?: string,
  ): Promise<ClarificationPage> {
    if (cursor && focus) invalid('CLARIFICATION_FOCUS_WITH_CURSOR');
    return this.prisma.$transaction(
      async (tx) => {
        const task = await this.taskOf(tx, taskId);
        const access = await this.access(tx, principal, task, 'read');
        const scope = { projectId: task.projectId, taskId };
        const anchor = cursor
          ? await tx.clarification.findFirst({
              where: { ...scope, id: cursor },
              select: { id: true, createdAt: true },
            })
          : null;
        if (cursor && !anchor) notFound();
        const rows = await tx.clarification.findMany({
          where: {
            ...scope,
            ...(focus ? { id: focus } : {}),
            ...(anchor
              ? {
                  OR: [
                    { createdAt: { lt: anchor.createdAt } },
                    { createdAt: anchor.createdAt, id: { lt: anchor.id } },
                  ],
                }
              : {}),
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: PAGE_SIZE + 1,
          include: {
            createdByStamp: ACTOR,
            responses: { include: RESPONSE, orderBy: { version: 'desc' }, take: 1 },
          },
        });
        if (focus && !rows.length) notFound();
        return {
          task: { version: task.version, generation: task.generation, workStatus: task.workStatus },
          canRespond:
            principal.kind === 'HUMAN' &&
            access.administrator &&
            !access.project.archivedAt &&
            !task.instance.retiredAt,
          items: rows.slice(0, PAGE_SIZE).map((row) => ({
            id: row.id,
            version: row.version,
            taskGeneration: row.taskGeneration,
            requirementGeneration: row.requirementGeneration,
            question: row.question,
            blocksTask: row.blocksTask,
            status: row.status,
            snapshotId: row.snapshotId,
            dependsOnTaskId: row.dependsOnTaskId,
            author: authorOf(row.createdByStamp),
            createdAt: row.createdAt.toISOString(),
            latestResponse: row.responses[0] ? responseOf(row.responses[0]) : null,
          })),
          nextCursor: rows.length > PAGE_SIZE ? rows[PAGE_SIZE - 1].id : null,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  responses(
    principal: V1Principal,
    taskId: string,
    clarificationId: string,
    beforeVersion?: number,
  ): Promise<ClarificationResponsePage> {
    return this.prisma.$transaction(
      async (tx) => {
        const task = await this.taskOf(tx, taskId);
        await this.access(tx, principal, task, 'read');
        await this.clarificationOf(tx, task, clarificationId);
        const rows = await tx.clarificationResponse.findMany({
          where: {
            clarificationId,
            ...(beforeVersion === undefined ? {} : { version: { lt: beforeVersion } }),
          },
          orderBy: { version: 'desc' },
          take: PAGE_SIZE + 1,
          include: RESPONSE,
        });
        return {
          items: rows.slice(0, PAGE_SIZE).map(responseOf),
          nextBeforeVersion: rows.length > PAGE_SIZE ? rows[PAGE_SIZE - 1].version : null,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  async mutate(
    principal: V1Principal,
    taskId: string,
    change: Change,
    operation: ClarificationWriteContext,
  ): Promise<ClarificationMutationResult> {
    const ref = await this.prisma.task.findUnique({
      where: { id: taskId },
      select: { projectId: true },
    });
    if (!ref) notFound();
    await this.authorization.resolveProjectContext(principal, ref.projectId, 'write');
    const text = (change.kind === 'ASK' ? change.input.question : change.input.body).trim();
    if (!text || text.includes('\0') || text.length > CLARIFICATION_TEXT_MAX_LENGTH)
      invalid('CLARIFICATION_TEXT_INVALID');
    const requestDigest = requestDigestOf({ ...operation, body: change.input });
    return runWithSerializableRetry(
      () =>
        this.prisma.$transaction(
          async (tx) => {
            await tx.$queryRaw(
              Prisma.sql`SELECT "id" FROM "workmesh_v1"."Project" WHERE "id" = ${ref.projectId}::uuid FOR UPDATE`,
            );
            await tx.$queryRaw(
              Prisma.sql`SELECT "id" FROM "workmesh_v1"."User" WHERE "id" = ${principal.userId}::uuid FOR SHARE`,
            );
            const task = await this.taskOf(tx, taskId);
            if (task.projectId !== ref.projectId) notFound();
            const access = await this.access(tx, principal, task, 'write');
            const stamp = await this.stampData(
              tx,
              principal,
              task,
              change.kind,
              access.administrator,
              access.membership.version,
              operation.now,
            );
            const scope = {
              projectScopeKey: projectScopeKey(task.projectId),
              principalScopeKey: principalScopeKey(principal),
              key: operation.key,
            };
            const prior = await tx.idempotentOperation.findUnique({
              where: { projectScopeKey_principalScopeKey_key: scope },
            });
            if (prior) {
              assertReplayable(
                { ...prior, resultRefs: {} },
                { ...operation, digest: requestDigest },
              );
              const result = prior.responseMetadata as Omit<
                ClarificationMutationResult,
                'replayed'
              >;
              return { ...result, replayed: true };
            }
            if (task.version !== change.input.expectedTaskVersion)
              staleVersion('TASK_VERSION_CONFLICT');
            const { id: stampId } = await tx.principalStamp.create({ data: stamp });
            const result =
              change.kind === 'ASK'
                ? await this.ask(tx, task, principal, change.input, text, stampId, operation.now)
                : await this.answer(
                    tx,
                    task,
                    change.clarificationId,
                    change.input,
                    text,
                    stampId,
                    operation.now,
                  );
            await tx.auditEvent.create({
              data: {
                projectId: task.projectId,
                actorStampId: stampId,
                action: change.kind === 'ASK' ? 'CLARIFICATION_ASK' : 'CLARIFICATION_ANSWER',
                targetType: 'CLARIFICATION',
                targetId: result.clarificationId,
                targetVersion: result.version,
                outcome: 'SUCCESS',
                details: { taskId, ...result },
              },
            });
            await tx.idempotentOperation.create({
              data: {
                projectId: task.projectId,
                ...scope,
                method: operation.method,
                route: operation.route,
                requestDigest,
                resultRefs: { taskId, ...result },
                responseMetadata: result,
                committedAt: operation.now,
              },
            });
            return { ...result, replayed: false };
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        ),
      isClarificationWriteConflict,
    );
  }

  private async ask(
    tx: Tx,
    task: Task,
    principal: V1Principal,
    input: ClarificationProposal,
    question: string,
    stampId: string,
    now: Date,
  ) {
    if (task.generation !== input.expectedTaskGeneration)
      conflict('CLARIFICATION_TASK_GENERATION_CHANGED');
    if (!canClarifyTask(task) || (task.workStatus !== 'ACTIVE' && task.workStatus !== 'BLOCKED'))
      conflict('TASK_CLARIFICATION_UNAVAILABLE');
    const claim =
      task.currentClaimId === input.claimId
        ? await tx.taskClaim.findFirst({
            where: {
              id: input.claimId,
              projectId: task.projectId,
              taskId: task.id,
              taskGeneration: task.generation,
              userId: principal.userId,
              credentialId: principal.agentCredentialId,
              releasedAt: null,
            },
            select: { id: true },
          })
        : null;
    if (!claim) conflict('CLAIM_INVALID');
    if (
      input.snapshotId &&
      (input.snapshotId !== task.currentSnapshotId ||
        !(await isCurrentClarificationSnapshot(tx, task, input.snapshotId, input.claimId)))
    )
      invalid('CLARIFICATION_SNAPSHOT_INVALID');
    if (input.dependsOnTaskId) {
      const step = await clarificationStepOf(tx, task);
      const dep =
        step &&
        (await tx.task.findFirst({
          where: {
            id: input.dependsOnTaskId,
            projectId: task.projectId,
            workflowInstanceId: task.workflowInstanceId,
            stepKey: { in: step.deps },
          },
          select: { id: true },
        }));
      if (!dep || dep.id === task.id) invalid('CLARIFICATION_DEPENDENCY_INVALID');
    }
    const clarification = await tx.clarification.create({
      data: {
        projectId: task.projectId,
        taskId: task.id,
        taskGeneration: task.generation,
        requirementGeneration: task.instance.requirement.generation,
        snapshotId: input.snapshotId ?? null,
        dependsOnTaskId: input.dependsOnTaskId ?? null,
        question,
        blocksTask: input.blocksTask,
        createdByStampId: stampId,
        createdAt: now,
      },
      select: { id: true },
    });
    const enteringBlock = input.blocksTask && task.workStatus === 'ACTIVE';
    if (input.blocksTask)
      await this.setTaskState(
        tx,
        task,
        'BLOCKED',
        enteringBlock ? clarification.id : task.clarificationBlockId,
      );
    return {
      clarificationId: clarification.id,
      responseId: null,
      version: 1,
      taskGeneration: task.generation,
      taskVersion: task.version + Number(input.blocksTask),
      taskWorkStatus: input.blocksTask ? 'BLOCKED' : task.workStatus,
      restoration: 'UNCHANGED' as const,
    };
  }

  private async answer(
    tx: Tx,
    task: Task,
    clarificationId: string,
    input: ClarificationAnswer,
    body: string,
    stampId: string,
    now: Date,
  ) {
    const item = await this.clarificationOf(tx, task, clarificationId);
    if (item.taskGeneration !== task.generation || task.instance.retiredAt)
      conflict('CLARIFICATION_TASK_GENERATION_CHANGED');
    if (item.version !== input.expectedVersion) staleVersion('CLARIFICATION_VERSION_CONFLICT');
    if (item.status === 'CONFIRMED') conflict('CLARIFICATION_ALREADY_CONFIRMED');
    const updated = await tx.clarification.updateMany({
      where: { id: item.id, version: item.version },
      data: {
        version: { increment: 1 },
        status: input.decision === 'CONFIRM' ? 'CONFIRMED' : 'DEFERRED',
      },
    });
    if (updated.count !== 1) staleVersion('CLARIFICATION_VERSION_CONFLICT');
    const response = await tx.clarificationResponse.create({
      data: {
        clarificationId,
        version: item.version + 1,
        decision: input.decision,
        body,
        createdByStampId: stampId,
        createdAt: now,
      },
      select: { id: true },
    });
    const restoration =
      input.decision === 'CONFIRM' && item.blocksTask ? await this.restore(tx, task) : 'UNCHANGED';
    return {
      clarificationId,
      responseId: response.id,
      version: item.version + 1,
      taskGeneration: task.generation,
      taskVersion: task.version + Number(restoration === 'RESUMED'),
      taskWorkStatus: restoration === 'RESUMED' ? 'ACTIVE' : task.workStatus,
      restoration,
    };
  }

  private async restore(tx: Tx, task: Task): Promise<ClarificationMutationResult['restoration']> {
    if (task.workStatus !== 'BLOCKED' || !task.clarificationBlockId || !canClarifyTask(task))
      return 'OTHER_BLOCK';
    const owner = await tx.clarification.findFirst({
      where: {
        id: task.clarificationBlockId,
        projectId: task.projectId,
        taskId: task.id,
        taskGeneration: task.generation,
        blocksTask: true,
      },
      select: { id: true },
    });
    if (!owner) return 'OTHER_BLOCK';
    const issue = await clarificationRecoveryIssue(tx, task);
    if (issue) return issue;
    await this.setTaskState(tx, task, 'ACTIVE', null);
    return 'RESUMED';
  }

  private async taskOf(tx: Tx, id: string) {
    const task = await tx.task.findUnique({ where: { id }, include: CLARIFICATION_TASK });
    if (!task) notFound();
    return task;
  }

  private async clarificationOf(tx: Tx, task: Task, id: string) {
    const row = await tx.clarification.findFirst({
      where: { id, projectId: task.projectId, taskId: task.id },
    });
    if (!row) notFound();
    return row;
  }

  private async access(tx: Tx, principal: V1Principal, task: Task, mode: 'read' | 'write') {
    const context = await this.authorization.resolveProjectContext(
      principal,
      task.projectId,
      mode,
      V1AuthorizationPrismaRepository.forTransaction(tx),
    );
    const administrator =
      context.membership.role === 'OWNER' || context.membership.role === 'ADMIN';
    if (principal.kind === 'AGENT') {
      if (task.responsibleUserId !== principal.userId || principal.roleIds?.[0] !== task.roleId)
        notFound();
      await this.authorization.requireScope(
        principal,
        task.projectId,
        mode === 'write' ? 'clarification:write' : 'task:read',
      );
    } else if (!administrator && task.responsibleUserId !== principal.userId) notFound();
    return { ...context, administrator };
  }

  private async stampData(
    tx: Tx,
    principal: V1Principal,
    task: Task,
    kind: Change['kind'],
    administrator: boolean,
    memberVersion: number,
    now: Date,
  ): Promise<Prisma.PrincipalStampUncheckedCreateInput> {
    if (kind === 'ANSWER' && (principal.kind !== 'HUMAN' || !principal.sessionId || !administrator))
      forbidden('CLARIFICATION_RESPONDER_REQUIRED');
    if (kind === 'ASK' && (principal.kind !== 'AGENT' || !principal.agentCredentialId))
      forbidden('CLARIFICATION_AGENT_REQUIRED');
    const user = await tx.user.findUnique({
      where: { id: principal.userId },
      select: { isActive: true, authVersion: true },
    });
    if (!user?.isActive || user.authVersion !== principal.authVersion)
      forbidden('CLARIFICATION_ACTOR_INACTIVE');
    const common = {
      kind: principal.kind,
      userId: principal.userId,
      projectId: task.projectId,
      memberVersion,
      userAuthVersion: user.authVersion,
      createdAt: now,
    };
    if (principal.kind === 'AGENT') {
      const id = principal.agentCredentialId!;
      await tx.$queryRaw(
        Prisma.sql`SELECT "id" FROM "workmesh_v1"."AgentCredential" WHERE "id" = ${id}::uuid FOR SHARE`,
      );
      const credential = await tx.agentCredential.findFirst({
        where: {
          id,
          userId: principal.userId,
          projectId: task.projectId,
          roleId: task.roleId,
          revokedAt: null,
          expiresAt: { gt: now },
          userAuthVersion: user.authVersion,
          scopes: { has: 'clarification:write' },
        },
        select: { scopes: true },
      });
      if (!credential) forbidden('CLARIFICATION_ACTOR_INACTIVE');
      return {
        ...common,
        agentCredentialId: id,
        roleId: task.roleId,
        scopeSnapshot: principal.scopes.filter((scope) => credential.scopes.includes(scope)),
      };
    }
    const id = principal.sessionId!;
    await tx.$queryRaw(
      Prisma.sql`SELECT "id" FROM "workmesh_v1"."WebSession" WHERE "id" = ${id}::uuid FOR SHARE`,
    );
    const session = await tx.webSession.findFirst({
      where: {
        id,
        userId: principal.userId,
        revokedAt: null,
        expiresAt: { gt: now },
        idleExpiresAt: { gt: now },
        OR: [{ userAuthVersion: user.authVersion }, { userAuthVersion: null }],
      },
      select: { id: true },
    });
    if (!session) forbidden('CLARIFICATION_ACTOR_INACTIVE');
    return { ...common, webSessionId: id, scopeSnapshot: [...principal.scopes] };
  }

  private async setTaskState(
    tx: Tx,
    task: Task,
    workStatus: 'ACTIVE' | 'BLOCKED',
    clarificationBlockId: string | null,
  ) {
    const updated = await tx.task.updateMany({
      where: {
        id: task.id,
        projectId: task.projectId,
        generation: task.generation,
        version: task.version,
        workStatus: task.workStatus,
        clarificationBlockId: task.clarificationBlockId,
      },
      data: { workStatus, clarificationBlockId, version: { increment: 1 } },
    });
    if (updated.count !== 1) staleVersion('TASK_VERSION_CONFLICT');
  }
}
