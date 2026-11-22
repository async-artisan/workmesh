CREATE TYPE "workmesh_v1"."ClarificationStatus" AS ENUM ('OPEN', 'DEFERRED', 'CONFIRMED');
CREATE TYPE "workmesh_v1"."ClarificationDecision" AS ENUM ('CONFIRM', 'DEFER');

ALTER TABLE "workmesh_v1"."Task" ADD COLUMN "clarificationBlockId" UUID;

CREATE TABLE "workmesh_v1"."Clarification" (
  "id" UUID NOT NULL,
  "projectId" UUID NOT NULL,
  "taskId" UUID NOT NULL,
  "taskGeneration" INTEGER NOT NULL,
  "requirementGeneration" INTEGER NOT NULL,
  "snapshotId" UUID,
  "dependsOnTaskId" UUID,
  "question" VARCHAR(4000) NOT NULL,
  "blocksTask" BOOLEAN NOT NULL,
  "status" "workmesh_v1"."ClarificationStatus" NOT NULL DEFAULT 'OPEN',
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdByStampId" UUID NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Clarification_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Clarification_versions_check" CHECK ("taskGeneration" >= 1 AND "requirementGeneration" >= 1 AND "version" >= 1),
  CONSTRAINT "Clarification_taskId_projectId_fkey" FOREIGN KEY ("taskId", "projectId") REFERENCES "workmesh_v1"."Task"("id", "projectId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "Clarification_dependsOnTaskId_projectId_fkey" FOREIGN KEY ("dependsOnTaskId", "projectId") REFERENCES "workmesh_v1"."Task"("id", "projectId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "Clarification_snapshotId_projectId_fkey" FOREIGN KEY ("snapshotId", "projectId") REFERENCES "workmesh_v1"."ContextSnapshot"("id", "projectId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "Clarification_createdByStampId_fkey" FOREIGN KEY ("createdByStampId") REFERENCES "workmesh_v1"."PrincipalStamp"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "workmesh_v1"."ClarificationResponse" (
  "id" UUID NOT NULL,
  "clarificationId" UUID NOT NULL,
  "version" INTEGER NOT NULL,
  "decision" "workmesh_v1"."ClarificationDecision" NOT NULL,
  "body" VARCHAR(4000) NOT NULL,
  "createdByStampId" UUID NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ClarificationResponse_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ClarificationResponse_version_check" CHECK ("version" >= 2),
  CONSTRAINT "ClarificationResponse_clarificationId_fkey" FOREIGN KEY ("clarificationId") REFERENCES "workmesh_v1"."Clarification"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ClarificationResponse_createdByStampId_fkey" FOREIGN KEY ("createdByStampId") REFERENCES "workmesh_v1"."PrincipalStamp"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "Clarification_pending_task_idx" ON "workmesh_v1"."Clarification"("projectId", "taskId", "taskGeneration", "blocksTask", "status");
CREATE INDEX "Clarification_history_idx" ON "workmesh_v1"."Clarification"("projectId", "taskId", "createdAt", "id");
CREATE UNIQUE INDEX "ClarificationResponse_clarificationId_version_key" ON "workmesh_v1"."ClarificationResponse"("clarificationId", "version");
