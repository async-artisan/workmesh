import { Prisma, type Task } from '../../../node_modules/.prisma/workmesh-v1-client';
import { V1_ERROR_CODES, WorkmeshError } from '@workmesh/shared';

type TaskVersion = Pick<Task, 'id' | 'version' | 'workStatus'>;
type PublishedTaskVersion = TaskVersion &
  Pick<Task, 'generation' | 'currentClaimId' | 'currentSnapshotId' | 'currentArtifactSetId'>;

export async function reopenTasksForBaseline(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  input:
    | { tasks: readonly TaskVersion[]; projectId?: undefined }
    | { tasks: readonly PublishedTaskVersion[]; projectId: string },
): Promise<void> {
  if (input.tasks.length === 0) return;
  const expected =
    input.projectId === undefined
      ? input.tasks.map(({ id, version, workStatus }) => ({ id, version, workStatus }))
      : input.tasks.map(
          ({
            id,
            version,
            workStatus,
            generation,
            currentClaimId,
            currentSnapshotId,
            currentArtifactSetId,
          }) => ({
            id,
            version,
            workStatus,
            generation,
            currentClaimId,
            currentSnapshotId,
            currentArtifactSetId,
          }),
        );
  const publicationGuards =
    input.projectId === undefined
      ? Prisma.empty
      : Prisma.sql`AND task."projectId" = ${input.projectId}::uuid
        AND task.generation = expected.generation
        AND task."currentClaimId" IS NOT DISTINCT FROM expected."currentClaimId"
        AND task."currentSnapshotId" IS NOT DISTINCT FROM expected."currentSnapshotId"
        AND task."currentArtifactSetId" IS NOT DISTINCT FROM expected."currentArtifactSetId"`;
  const updated = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    UPDATE "workmesh_v1"."Task" AS task
    SET version = task.version + 1,
        generation = task.generation + 1,
        "executionStatus" = 'OPEN',
        "workStatus" = CASE WHEN expected."workStatus" IN ('PAUSED', 'CANCELLED')
          THEN task."workStatus" ELSE 'ACTIVE' END,
        "clarificationBlockId" = NULL,
        "currentClaimId" = NULL,
        "currentSnapshotId" = NULL,
        "currentArtifactSetId" = NULL
    FROM jsonb_to_recordset(${JSON.stringify(expected)}::jsonb) AS expected(
      id uuid, version integer, "workStatus" text, generation integer,
      "currentClaimId" uuid, "currentSnapshotId" uuid, "currentArtifactSetId" uuid
    )
    WHERE task.id = expected.id AND task.version = expected.version ${publicationGuards}
    RETURNING task.id
  `);
  if (updated.length === input.tasks.length) return;
  const updatedIds = new Set(updated.map(({ id }) => id));
  const conflict = input.tasks.find(({ id }) => !updatedIds.has(id));
  throw new WorkmeshError(
    V1_ERROR_CODES.VERSION_CONFLICT,
    'TASK_VERSION_CONFLICT',
    { taskId: conflict?.id },
    409,
  );
}
