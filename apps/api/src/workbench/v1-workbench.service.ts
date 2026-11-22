import { Injectable } from '@nestjs/common';
import {
  workflowStepDisplayNameOf,
  V1_ERROR_CODES,
  WorkmeshError,
  type Principal,
  type TaskClaimEligibility,
  type ChangeGuidance,
  type WorkbenchCoverage,
  type WorkbenchReviewAttention,
  type WorkbenchStreamCoverage,
  type WorkbenchTaskFollowup,
} from '@workmesh/shared';
import { V1AuthorizationService } from '../auth/v1-authorization';
import { V1AuthorizationPrismaRepository } from '../auth/v1-authorization.prisma-repository';
import { Prisma } from '../../../node_modules/.prisma/workmesh-v1-client';
import { PrismaService } from '../prisma/prisma.service';
import { V1ReviewService } from '../reviews/v1-review.service';
import { V1ChangeService } from '../tasks/v1-change.service';
import { V1ReadyService } from '../tasks/v1-ready.service';
import { attachDependencyImpact } from './v1-workbench-dependency-impact';
import { workbenchPageCoverage, workbenchReviewAttention } from './v1-workbench-attention';
import { readWorkbenchFollowups } from './v1-workbench-followups';
import { readProjectBlockers } from './v1-project-blockers';

type ProjectRow = { id: string; key: string; name: string };

type WorkbenchRequirement = { code: string; title: string };
type WorkbenchRole = { id: string; key: string; title: string };

export type WorkbenchReviewItem = {
  attention: WorkbenchReviewAttention;
  blocking?: number | null;
  dependencyImpact?: import('@workmesh/shared').DependencyImpact;
  reviewId: string;
  kind: string;
  status: string;
  version: number;
  projectId: string;
  projectKey: string;
  projectName: string;
  requirement: WorkbenchRequirement | null;
  subjectLabel: string;
  stepDisplayName?: string | null;
  role: WorkbenchRole | null;
  slots: Array<{
    id: string;
    slotKey: string;
    requiredUserId: string;
    requiredRoleId: string | null;
    decided: boolean;
    viewerCanDecide: boolean;
  }>;
  ageSeconds: number | null;
  evidence: {
    artifactCount: number;
    hasPr: boolean;
    artifactKinds: string[];
    checks: { total: number; failed: number };
    codeRefs: number;
  };
};

export type WorkbenchChangeItem = {
  blocking?: number | null;
  dependencyImpact?: import('@workmesh/shared').DependencyImpact;
  recipientId: string;
  eventId: string;
  projectId: string;
  projectKey: string;
  projectName: string;
  requirement: WorkbenchRequirement | null;
  changedFields: string[];
  targets: unknown;
  pendingRoles: Array<{ key: string; title: string }>;
  version: number;
  createdAt: string;
  ageSeconds: number;
  guidance?: ChangeGuidance;
};

export type WorkbenchReadyTaskItem = {
  blocking?: number | null;
  dependencyImpact?: import('@workmesh/shared').DependencyImpact;
  taskId: string;
  projectId: string;
  projectKey: string;
  projectName: string;
  requirement: WorkbenchRequirement | null;
  role: { key: string; title: string } | null;
  stepKey: string;
  stepDisplayName?: string | null;
  executionStatus: string;
  workStatus: string;
  ageSeconds: number | null;
  responsibleUser: { id: string; email: string } | null;
  claimEligibility: TaskClaimEligibility;
};

/** 逾期审批（到期未决定）：工作台置顶展示，跨项目按 dueAt 升序。 */
export type WorkbenchOverdueApprovalItem = {
  slotId: string;
  slotKey: string;
  kind: string;
  reviewId: string;
  projectId: string;
  projectKey: string;
  projectName: string;
  dueAt: string;
  escalated: boolean;
  overdueSeconds: number;
};

type ProjectResult = {
  reviews: WorkbenchReviewItem[];
  changes: WorkbenchChangeItem[];
  readyTasks: WorkbenchReadyTaskItem[];
  followups: WorkbenchTaskFollowup[];
  coverage: WorkbenchStreamCoverage[];
};

function errorText(error: unknown): string {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    const message = (error as { message?: unknown }).message;
    if (code && message) return `[${String(code)}] ${String(message)}`;
    if (message) return String(message);
  }
  return String(error);
}

function ageSecondsOf(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const time = value instanceof Date ? value.getTime() : new Date(value).getTime();
  if (!Number.isFinite(time)) return null;
  return Math.max(0, Math.floor((Date.now() - time) / 1000));
}

function readValue<T>(result: PromiseSettledResult<T>): T {
  if (result.status === 'rejected') throw result.reason;
  return result.value;
}

/**
 * 工作台只读聚合：一次请求返回“待我签字 / 待知悉变更 / 前置任务已完成”。
 * 权限过滤复用各领域 service；本服务只做跨实体补齐人类可读标签，不写任何事实。
 */
@Injectable()
export class V1WorkbenchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authorization: V1AuthorizationService,
    private readonly reviews: V1ReviewService,
    private readonly changes: V1ChangeService,
    private readonly ready: V1ReadyService,
  ) {}

  async projectBlockers(principal: Principal, projectId: string, cursor?: string) {
    return this.prisma.$transaction(
      async (tx) => {
        const context = await this.authorization.resolveProjectContext(
          principal,
          projectId,
          'read',
          V1AuthorizationPrismaRepository.forTransaction(tx),
        );
        if (principal.kind !== 'HUMAN' || !['OWNER', 'ADMIN'].includes(context.membership.role))
          throw new WorkmeshError(
            V1_ERROR_CODES.FORBIDDEN,
            'PROJECT_BLOCKERS_NOT_READABLE',
            undefined,
            403,
          );
        if (context.project.archivedAt)
          return { projectId, items: [], checkedAt: new Date().toISOString(), nextCursor: null };
        return readProjectBlockers(tx, projectId, cursor);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  async get(principal: Principal, projectId: string | null) {
    const projects = await this.prisma.project.findMany({
      where: {
        archivedAt: null,
        members: { some: { userId: principal.userId, revokedAt: null } },
        ...(projectId ? { id: projectId } : {}),
      },
      select: { id: true, key: true, name: true },
      orderBy: { updatedAt: 'desc' },
    });

    const warnings: string[] = [];
    // Bound database fan-out while retaining every authorized project and its order.
    // Each project also performs several domain reads and enrichment queries.
    const results = new Array<ProjectResult>(projects.length);
    let nextProject = 0;
    await Promise.all(
      Array.from({ length: Math.min(4, projects.length) }, async () => {
        while (nextProject < projects.length) {
          const index = nextProject++;
          results[index] = await this.loadProject(principal, projects[index], warnings);
        }
      }),
    );
    const reviews = results.flatMap((result) => result.reviews);
    const changes = results.flatMap((result) => result.changes);
    const readyTasks = results.flatMap((result) => result.readyTasks);
    const followups = results.flatMap((result) => result.followups);
    const overdue = await this.loadOverdueApprovals(projects, warnings);
    const overdueApprovals = overdue.items;
    const coverage: WorkbenchCoverage = {
      countBasis: 'LOADED_ROWS',
      checkedAt: new Date().toISOString(),
      streams: [...results.flatMap((result) => result.coverage), overdue.coverage],
    };

    return {
      counts: {
        reviews: reviews.length,
        changes: changes.length,
        readyTasks: readyTasks.length,
        overdueApprovals: overdueApprovals.length,
        total: reviews.length + changes.length + readyTasks.length,
      },
      reviews,
      changes,
      readyTasks,
      followups,
      overdueApprovals,
      coverage,
      warnings,
    };
  }

  /** 跨项目读取「到期且未决定」的审批槽；只读展示，升级动作仍在项目内手动触发。 */
  private async loadOverdueApprovals(
    projects: readonly ProjectRow[],
    warnings: string[],
  ): Promise<{ items: WorkbenchOverdueApprovalItem[]; coverage: WorkbenchStreamCoverage }> {
    const now = new Date();
    const scope = {
      stream: 'OVERDUE_APPROVALS' as const,
      projectIds: projects.map((project) => project.id),
      projectKey: null,
      checkedAt: now.toISOString(),
    };
    if (projects.length === 0) {
      return {
        items: [],
        coverage: workbenchPageCoverage({
          ...scope,
          loadedCount: 0,
          page: { status: 'fulfilled', value: { nextCursor: null } },
        }),
      };
    }
    let rows;
    try {
      rows = await this.prisma.approvalSlot.findMany({
        where: {
          projectId: { in: projects.map((project) => project.id) },
          reviewRequest: { status: 'OPEN' },
          dueAt: { lte: now },
          decisions: { none: {} },
        },
        orderBy: { dueAt: 'asc' },
        take: 51,
        select: {
          id: true,
          slotKey: true,
          kind: true,
          reviewRequestId: true,
          projectId: true,
          dueAt: true,
          escalatedAt: true,
        },
      });
    } catch (error) {
      warnings.push(`逾期审批加载失败（${errorText(error)}）`);
      return {
        items: [],
        coverage: workbenchPageCoverage({
          ...scope,
          loadedCount: 0,
          page: { status: 'rejected', reason: error },
        }),
      };
    }
    const projectById = new Map(projects.map((project) => [project.id, project]));
    const items = rows.slice(0, 50).flatMap((row) => {
      const project = projectById.get(row.projectId);
      if (!project || !row.dueAt) return [];
      const dueTime =
        row.dueAt instanceof Date ? row.dueAt.getTime() : new Date(row.dueAt).getTime();
      return [
        {
          slotId: row.id,
          slotKey: row.slotKey,
          kind: row.kind,
          reviewId: row.reviewRequestId,
          projectId: project.id,
          projectKey: project.key,
          projectName: project.name,
          dueAt: new Date(dueTime).toISOString(),
          escalated: Boolean(row.escalatedAt),
          overdueSeconds: Math.max(0, Math.floor((now.getTime() - dueTime) / 1000)),
        },
      ];
    });
    return {
      items,
      coverage: workbenchPageCoverage({
        ...scope,
        checkedAt: new Date().toISOString(),
        loadedCount: items.length,
        // This globally capped view has no continuation token. It is still partial at 51 rows.
        page: { status: 'fulfilled', value: { hasMore: rows.length > 50, nextCursor: null } },
      }),
    };
  }

  private async loadProject(
    principal: Principal,
    project: ProjectRow,
    warnings: string[],
  ): Promise<ProjectResult> {
    const [context, reviewPage, changePage, readyPage] = await Promise.allSettled([
      this.authorization.resolveProjectContext(principal, project.id, 'read'),
      this.reviews.listReviews(principal, {
        projectId: project.id,
        assignedToMe: true,
        status: 'OPEN',
        limit: 50,
      }),
      this.changes.listRecipients(principal, {
        projectId: project.id,
        ackedOnly: false,
        limit: 100,
      }),
      this.ready.ready(principal, project.id, { limit: 50 }),
    ]);

    const activeRoleIds = context.status === 'fulfilled' ? context.value.activeRoleIds : [];
    if (context.status === 'rejected')
      warnings.push(`${project.key}：无法读取项目权限（${errorText(context.reason)}）`);
    if (reviewPage.status === 'rejected')
      warnings.push(`${project.key}：评审数据加载失败（${errorText(reviewPage.reason)}）`);
    if (changePage.status === 'rejected')
      warnings.push(`${project.key}：变更数据加载失败（${errorText(changePage.reason)}）`);
    if (readyPage.status === 'rejected')
      warnings.push(`${project.key}：前置任务状态加载失败（${errorText(readyPage.reason)}）`);

    const reviewItems = reviewPage.status === 'fulfilled' ? reviewPage.value.items : [];
    const recipients =
      changePage.status === 'fulfilled'
        ? changePage.value.items.filter((item) => !item.ackedAt)
        : [];
    const readyItems = readyPage.status === 'fulfilled' ? readyPage.value.items : [];

    const enriched = await Promise.allSettled([
      this.enrichReviews(principal, project, reviewItems, activeRoleIds),
      this.enrichChanges(project, recipients),
      this.enrichReadyTasks(project, readyItems),
    ]);
    const [reviewResult, changeResult, readyResult] = enriched;
    const reviews = reviewResult.status === 'fulfilled' ? reviewResult.value : [];
    const changes = changeResult.status === 'fulfilled' ? changeResult.value : [];
    const readyTasks = readyResult.status === 'fulfilled' ? readyResult.value : [];
    const [followupPage] = await Promise.allSettled([
      principal.kind === 'HUMAN' && context.status === 'fulfilled'
        ? readWorkbenchFollowups(this.prisma, {
            userId: principal.userId,
            projectId: project.id,
            projectName: project.name,
            claimableIds: readyTasks
              .filter((item) => item.claimEligibility?.canClaim)
              .map((item) => item.taskId),
            activeRoleIds,
          })
        : Promise.resolve({ items: [], hasMore: false }),
    ]);
    const followups = followupPage.status === 'fulfilled' ? followupPage.value.items : [];
    if (followupPage.status === 'rejected')
      warnings.push(`${project.key}：任务跟进状态加载失败（${errorText(followupPage.reason)}）`);
    const checkedAt = new Date().toISOString();
    for (const [index, label] of ['评审', '变更', '前置任务'].entries()) {
      const outcome = enriched[index];
      if (outcome.status === 'rejected')
        warnings.push(`${project.key}：${label}摘要加载失败（${errorText(outcome.reason)}）`);
    }
    const result: ProjectResult = {
      reviews,
      changes,
      readyTasks,
      followups,
      coverage: [
        workbenchPageCoverage({
          stream: 'REVIEWS',
          projectIds: [project.id],
          projectKey: project.key,
          loadedCount: reviews.length,
          checkedAt,
          page: reviewPage,
          ...(reviewResult.status === 'rejected' ? { enrichmentError: reviewResult.reason } : {}),
          permissionsUnavailable: context.status === 'rejected',
        }),
        workbenchPageCoverage({
          stream: 'CHANGES',
          projectIds: [project.id],
          projectKey: project.key,
          loadedCount: changes.length,
          checkedAt,
          page: changePage,
          ...(changeResult.status === 'rejected' ? { enrichmentError: changeResult.reason } : {}),
        }),
        workbenchPageCoverage({
          stream: 'READY_TASKS',
          projectIds: [project.id],
          projectKey: project.key,
          loadedCount: readyTasks.length,
          checkedAt,
          page: readyPage,
          ...(readyResult.status === 'rejected' ? { enrichmentError: readyResult.reason } : {}),
        }),
        workbenchPageCoverage({
          stream: 'TASK_FOLLOWUPS',
          projectIds: [project.id],
          projectKey: project.key,
          loadedCount: followups.length,
          checkedAt,
          page: followupPage,
          permissionsUnavailable: context.status === 'rejected',
        }),
      ],
    };
    await attachDependencyImpact(this.prisma, project.id, result, async () => {
      await this.authorization.requireScope(principal, project.id, 'task:read');
      await this.authorization.resolveProjectContext(principal, project.id, 'read');
    });
    return result;
  }

  private async enrichReviews(
    principal: Principal,
    project: ProjectRow,
    items: Awaited<ReturnType<V1ReviewService['listReviews']>>['items'],
    activeRoleIds: readonly string[],
  ): Promise<WorkbenchReviewItem[]> {
    if (items.length === 0) return [];

    const reviewIds = items.map((item) => item.id);
    const documentRevisionIds = [
      ...new Set(
        items.flatMap((item) => (item.documentRevisionId ? [item.documentRevisionId] : [])),
      ),
    ];
    const taskIds = [...new Set(items.flatMap((item) => (item.taskId ? [item.taskId] : [])))];
    const artifactSetIds = [
      ...new Set(items.flatMap((item) => (item.artifactSetId ? [item.artifactSetId] : []))),
    ];

    // Keep the project's concurrency slot until all reads in the batch have finished.
    const [createdRowsResult, revisionsResult, tasksResult, artifactSetsResult] =
      await Promise.allSettled([
        this.prisma.reviewRequest.findMany({
          where: { id: { in: reviewIds } },
          select: { id: true, createdAt: true },
        }),
        documentRevisionIds.length
          ? this.prisma.documentRevision.findMany({
              where: { id: { in: documentRevisionIds } },
              select: { id: true, title: true, document: { select: { requirementId: true } } },
            })
          : Promise.resolve([]),
        taskIds.length
          ? this.prisma.task.findMany({
              where: { id: { in: taskIds } },
              select: {
                id: true,
                stepKey: true,
                roleId: true,
                instance: {
                  select: {
                    definitionRevisionId: true,
                    requirement: { select: { code: true, title: true } },
                  },
                },
              },
            })
          : Promise.resolve([]),
        artifactSetIds.length
          ? this.prisma.artifactSet.findMany({
              where: { id: { in: artifactSetIds } },
              select: {
                id: true,
                artifacts: {
                  select: {
                    id: true,
                    kind: true,
                    checks: true,
                    commitSha: true,
                    projectRepositoryId: true,
                  },
                },
              },
            })
          : Promise.resolve([]),
      ]);
    const createdRows = readValue(createdRowsResult);
    const revisions = readValue(revisionsResult);
    const tasks = readValue(tasksResult);
    const artifactSets = readValue(artifactSetsResult);

    const documentRequirementIds = [
      ...new Set(
        revisions.flatMap((revision) =>
          revision.document.requirementId ? [revision.document.requirementId] : [],
        ),
      ),
    ];
    const roleIds = [
      ...new Set([
        ...items.flatMap((item) =>
          item.slots.flatMap((slot) => (slot.requiredRoleId ? [slot.requiredRoleId] : [])),
        ),
        ...tasks.map((task) => task.roleId),
      ]),
    ];
    const workflowRevisionIds = [
      ...new Set(
        tasks.flatMap((task) =>
          task.instance.definitionRevisionId ? [task.instance.definitionRevisionId] : [],
        ),
      ),
    ];
    const [rolesResult, documentRequirementsResult, workflowRevisionsResult] =
      await Promise.allSettled([
        this.prisma.projectRole.findMany({
          where: { id: { in: roleIds } },
          select: { id: true, key: true, title: true },
        }),
        documentRequirementIds.length
          ? this.prisma.requirement.findMany({
              where: { id: { in: documentRequirementIds } },
              select: { id: true, code: true, title: true },
            })
          : Promise.resolve([]),
        workflowRevisionIds.length
          ? this.prisma.workflowRevision.findMany({
              where: { id: { in: workflowRevisionIds }, projectId: project.id },
              select: { id: true, definition: true },
            })
          : Promise.resolve([]),
      ]);

    const roles = readValue(rolesResult);
    const documentRequirements = readValue(documentRequirementsResult);
    const workflowRevisions = readValue(workflowRevisionsResult);
    const createdAtById = new Map(createdRows.map((row) => [row.id, row.createdAt]));
    const documentRevisionById = new Map(revisions.map((revision) => [revision.id, revision]));
    const taskById = new Map(tasks.map((task) => [task.id, task]));
    const workflowDefinitionByRevision = new Map(
      workflowRevisions.map((revision) => [revision.id, revision.definition]),
    );
    const artifactSetById = new Map(artifactSets.map((set) => [set.id, set]));
    const roleById = new Map(roles.map((role) => [role.id, role]));
    const documentRequirementById = new Map(
      documentRequirements.map((requirement) => [requirement.id, requirement]),
    );

    return items.map((item) => {
      const revision = item.documentRevisionId
        ? documentRevisionById.get(item.documentRevisionId)
        : undefined;
      const task = item.taskId ? taskById.get(item.taskId) : undefined;
      const artifactSet = item.artifactSetId ? artifactSetById.get(item.artifactSetId) : undefined;
      const artifacts = artifactSet?.artifacts ?? [];
      const checkEntries = artifacts.flatMap((artifact) =>
        Array.isArray(artifact.checks) ? artifact.checks : [],
      );
      const failedChecks = checkEntries.filter(
        (entry) =>
          typeof entry === 'object' &&
          entry !== null &&
          (entry as { passed?: unknown }).passed === false,
      ).length;
      const requirement =
        (revision?.document.requirementId
          ? documentRequirementById.get(revision.document.requirementId)
          : undefined) ?? task?.instance.requirement;
      const roleId =
        task?.roleId ?? (item.slots.length === 1 ? item.slots[0].requiredRoleId : null);
      const role = roleId ? roleById.get(roleId) : undefined;
      const decidedSlotIds = new Set(item.decisions.map((decision) => decision.approvalSlotId));
      const slots = item.slots.map((slot) => {
        const decided = decidedSlotIds.has(slot.id);
        const viewerCanDecide =
          principal.kind === 'HUMAN' &&
          item.status === 'OPEN' &&
          !decided &&
          (slot.requiredUserId === principal.userId ||
            (slot.requiredRoleId ? activeRoleIds.includes(slot.requiredRoleId) : false));
        return {
          id: slot.id,
          slotKey: slot.slotKey,
          requiredUserId: slot.requiredUserId,
          requiredRoleId: slot.requiredRoleId,
          decided,
          viewerCanDecide,
        };
      });

      return {
        attention: workbenchReviewAttention({
          reviewId: item.id,
          reviewVersion: item.version,
          checkedAt: new Date().toISOString(),
          checks: { total: checkEntries.length, failed: failedChecks },
          role: role ? { id: role.id, key: role.key, title: role.title } : null,
        }),
        reviewId: item.id,
        kind: item.kind,
        status: item.status,
        version: item.version,
        projectId: project.id,
        projectKey: project.key,
        projectName: project.name,
        requirement: requirement ? { code: requirement.code, title: requirement.title } : null,
        subjectLabel: revision?.title ?? task?.stepKey ?? item.kind,
        stepDisplayName: task?.instance.definitionRevisionId
          ? workflowStepDisplayNameOf(
              workflowDefinitionByRevision.get(task.instance.definitionRevisionId),
              task.stepKey,
            )
          : null,
        role: role ? { id: role.id, key: role.key, title: role.title } : null,
        slots,
        ageSeconds: ageSecondsOf(createdAtById.get(item.id)),
        evidence: {
          artifactCount: artifacts.length || (item.documentRevisionId ? 1 : 0),
          hasPr: artifacts.some((artifact) => artifact.commitSha || artifact.projectRepositoryId),
          artifactKinds: [...new Set(artifacts.map((artifact) => artifact.kind))],
          checks: { total: checkEntries.length, failed: failedChecks },
          codeRefs: artifacts.filter((artifact) => artifact.commitSha).length,
        },
      };
    });
  }

  private async enrichChanges(
    project: ProjectRow,
    recipients: Awaited<ReturnType<V1ChangeService['listRecipients']>>['items'],
  ): Promise<WorkbenchChangeItem[]> {
    if (recipients.length === 0) return [];

    const eventIds = [...new Set(recipients.map((recipient) => recipient.eventId))];
    const [events, pending] = await Promise.all([
      this.prisma.changeEvent.findMany({
        where: { id: { in: eventIds }, projectId: project.id },
        select: {
          id: true,
          requirementId: true,
          changedFields: true,
          targets: true,
          createdAt: true,
        },
      }),
      this.prisma.changeRecipient.findMany({
        where: { eventId: { in: eventIds }, projectId: project.id, ackedAt: null },
        select: { eventId: true, roleId: true },
      }),
    ]);

    const requirementIds = [
      ...new Set(events.flatMap((event) => (event.requirementId ? [event.requirementId] : []))),
    ];
    const roleIds = [...new Set(pending.flatMap((row) => (row.roleId ? [row.roleId] : [])))];
    const [requirements, roles] = await Promise.all([
      requirementIds.length
        ? this.prisma.requirement.findMany({
            where: { id: { in: requirementIds } },
            select: { id: true, code: true, title: true },
          })
        : Promise.resolve([]),
      roleIds.length
        ? this.prisma.projectRole.findMany({
            where: { id: { in: roleIds } },
            select: { id: true, key: true, title: true },
          })
        : Promise.resolve([]),
    ]);

    const eventById = new Map(events.map((event) => [event.id, event]));
    const requirementById = new Map(
      requirements.map((requirement) => [requirement.id, requirement]),
    );
    const roleById = new Map(roles.map((role) => [role.id, role]));
    const pendingByEvent = new Map<string, string[]>();
    for (const row of pending) {
      if (!row.roleId) continue;
      const list = pendingByEvent.get(row.eventId) ?? [];
      list.push(row.roleId);
      pendingByEvent.set(row.eventId, list);
    }

    return recipients.map((recipient) => {
      const event = eventById.get(recipient.eventId);
      const requirement = event?.requirementId
        ? requirementById.get(event.requirementId)
        : undefined;
      const pendingRoles = (pendingByEvent.get(recipient.eventId) ?? [])
        .map((roleId) => roleById.get(roleId))
        .filter((role): role is NonNullable<typeof role> => Boolean(role))
        .map((role) => ({ key: role.key, title: role.title }));

      return {
        recipientId: recipient.id,
        eventId: recipient.eventId,
        projectId: project.id,
        projectKey: project.key,
        projectName: project.name,
        requirement: requirement ? { code: requirement.code, title: requirement.title } : null,
        changedFields: event?.changedFields ?? [],
        targets: event?.targets ?? null,
        pendingRoles,
        version: recipient.version,
        createdAt: recipient.createdAt,
        ageSeconds: ageSecondsOf(recipient.createdAt) ?? 0,
        guidance: recipient.guidance,
      };
    });
  }

  private async enrichReadyTasks(
    project: ProjectRow,
    items: Awaited<ReturnType<V1ReadyService['ready']>>['items'],
  ): Promise<WorkbenchReadyTaskItem[]> {
    if (items.length === 0) return [];

    const tasks = await this.prisma.task.findMany({
      where: { id: { in: items.map((item) => item.id) } },
      select: {
        id: true,
        stepKey: true,
        roleId: true,
        responsibleUser: { select: { id: true, email: true } },
        instance: {
          select: {
            definitionRevisionId: true,
            requirement: { select: { code: true, title: true } },
          },
        },
        role: { select: { key: true, title: true } },
      },
    });
    const taskById = new Map(tasks.map((task) => [task.id, task]));
    const workflowRevisionIds = [
      ...new Set(
        tasks.flatMap((task) =>
          task.instance.definitionRevisionId ? [task.instance.definitionRevisionId] : [],
        ),
      ),
    ];
    const workflowRevisions = workflowRevisionIds.length
      ? await this.prisma.workflowRevision.findMany({
          where: { id: { in: workflowRevisionIds }, projectId: project.id },
          select: { id: true, definition: true },
        })
      : [];
    const workflowDefinitionByRevision = new Map(
      workflowRevisions.map((revision) => [revision.id, revision.definition]),
    );

    return items.map((item) => {
      const task = taskById.get(item.id);
      return {
        taskId: item.id,
        projectId: project.id,
        projectKey: project.key,
        projectName: project.name,
        requirement: task?.instance.requirement ?? null,
        role: task?.role ?? null,
        stepKey: item.stepKey,
        stepDisplayName: task?.instance.definitionRevisionId
          ? workflowStepDisplayNameOf(
              workflowDefinitionByRevision.get(task.instance.definitionRevisionId),
              item.stepKey,
            )
          : null,
        executionStatus: item.executionStatus,
        workStatus: item.workStatus,
        ageSeconds: null,
        responsibleUser: task?.responsibleUser ?? null,
        claimEligibility: item.claimEligibility,
      };
    });
  }
}
