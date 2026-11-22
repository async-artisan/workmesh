import type { WorkbenchTaskFollowup } from '@workmesh/shared';
import { Prisma } from '../../../node_modules/.prisma/workmesh-v1-client';
import type { PrismaService } from '../prisma/prisma.service';

const LIMIT = 50;

/** Read current task/decision facts together; older generations cannot consume the row budget. */
export async function readWorkbenchFollowups(
  prisma: PrismaService,
  input: {
    projectId: string;
    projectName: string;
    userId: string;
    claimableIds: string[];
    activeRoleIds: readonly string[];
  },
) {
  const { projectId, projectName, userId, claimableIds, activeRoleIds } = input;
  const owned = Prisma.sql`t."responsibleUserId" = ${userId}::uuid`;
  const rows = await prisma.$queryRaw<
    Array<
      Omit<
        WorkbenchTaskFollowup,
        'projectId' | 'projectName' | 'requirement' | 'role' | 'ageSeconds'
      > & {
        code: string;
        title: string;
        roleKey: string;
        roleTitle: string;
        since: Date;
      }
    >
  >(Prisma.sql`
    SELECT followup.*, t.id AS "taskId", t."stepKey", q.code, q.title,
           role.key AS "roleKey", role.title AS "roleTitle"
    FROM workmesh_v1."Task" t
    JOIN workmesh_v1."WorkflowInstance" w ON w.id = t."workflowInstanceId" AND w."projectId" = t."projectId"
    JOIN workmesh_v1."Requirement" q ON q.id = w."requirementId" AND q."projectId" = t."projectId"
    JOIN workmesh_v1."ProjectRole" role ON role.id = t."roleId" AND role."projectId" = t."projectId"
    JOIN workmesh_v1."Project" p ON p.id = t."projectId" AND p."archivedAt" IS NULL
    JOIN workmesh_v1."ProjectMember" m ON m."projectId" = p.id AND m."userId" = ${userId}::uuid AND m."revokedAt" IS NULL
    JOIN LATERAL (
      SELECT 'CLARIFICATION' AS kind, c.id AS "targetId", c."createdAt" AS since,
             m.role IN ('OWNER', 'ADMIN') AS actionable, c.status = 'DEFERRED' AS deferred
      FROM workmesh_v1."Clarification" c
      WHERE c."taskId" = t.id AND c."projectId" = t."projectId"
        AND c."taskGeneration" = t.generation AND c."requirementGeneration" = q.generation
        AND c.status IN ('OPEN', 'DEFERRED') AND t."executionStatus" IN ('OPEN', 'IN_PROGRESS')
        AND (m.role IN ('OWNER', 'ADMIN') OR (${owned} AND c."blocksTask"))
      UNION ALL
      SELECT 'REWORK', r.id, d."createdAt",
             t."workStatus" = 'ACTIVE' AND (
               t.id = ANY(${claimableIds}::uuid[]) OR
               (t."executionStatus" = 'IN_PROGRESS' AND t."currentClaimId" IS NOT NULL
                 AND t."roleId" = ANY(${activeRoleIds}::uuid[]))
             ), FALSE
      FROM LATERAL (
        SELECT prior.id, prior."projectId", prior."taskGeneration", prior.status
        FROM workmesh_v1."ReviewRequest" prior
        WHERE ${owned} AND prior."taskId" = t.id AND prior."projectId" = t."projectId"
          AND prior.kind IN ('TASK_ACCEPTANCE', 'RELEASE_ACCEPTANCE')
          AND prior."artifactSetId" IS NOT NULL AND prior."taskGeneration" <= t.generation
        ORDER BY prior."taskGeneration" DESC, prior."createdAt" DESC, prior.id DESC
        LIMIT 1
      ) r
      JOIN workmesh_v1."ReviewDecision" d ON d."reviewRequestId" = r.id AND d."projectId" = r."projectId"
      WHERE r.status = 'CHANGES_REQUESTED' AND r."taskGeneration" < t.generation AND d.decision = 'CHANGES_REQUESTED'
        AND NOT EXISTS (SELECT 1 FROM workmesh_v1."ReviewDecisionRevocation" v WHERE v."decisionId" = d.id)
        AND t."executionStatus" IN ('OPEN', 'IN_PROGRESS')
      UNION ALL
      SELECT 'REVIEW_WAIT', r.id, r."createdAt", FALSE, FALSE
      FROM workmesh_v1."ReviewRequest" r
      WHERE ${owned} AND r."taskId" = t.id AND r."projectId" = t."projectId"
        AND r.kind IN ('TASK_ACCEPTANCE', 'RELEASE_ACCEPTANCE') AND r.status = 'OPEN'
        AND r."taskGeneration" = t.generation AND r."artifactSetId" = t."currentArtifactSetId"
        AND t."executionStatus" = 'REVIEW_PENDING'
    ) followup ON TRUE
    WHERE t."projectId" = ${projectId}::uuid AND w."retiredAt" IS NULL
      AND q."workStatus" = 'ACTIVE' AND w."workStatus" = 'ACTIVE'
      AND t."executionStatus" IN ('OPEN', 'IN_PROGRESS', 'REVIEW_PENDING')
      AND t."workStatus" IN ('ACTIVE', 'BLOCKED', 'PAUSED')
    ORDER BY followup.actionable DESC, followup.since, followup."targetId"
    LIMIT ${LIMIT + 1}
  `);
  const now = Date.now();
  return {
    items: rows.slice(0, LIMIT).map(({ since, code, title, roleKey, roleTitle, ...row }) => ({
      ...row,
      projectId,
      projectName,
      requirement: { code, title },
      role: { key: roleKey, title: roleTitle },
      ageSeconds: Math.max(0, Math.floor((now - since.getTime()) / 1000)),
    })),
    hasMore: rows.length > LIMIT,
  };
}
