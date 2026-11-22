import { describe, expect, it, vi } from 'vitest';
import type { VerificationCollection } from '@workmesh/shared';
import type { PrismaService } from '../prisma/prisma.service';
import { V1AuthorizationService } from '../auth/v1-authorization';
import type { V1Principal } from '../auth/v1-policy';
import { V1VerificationService } from './v1-verification.service';

const PROJECT_ID = 'project-1';
const ARTIFACT_SET_ID = 'artifact-set-1';
const REPOSITORY_A = 'repository-a';
const REPOSITORY_B = 'repository-b';
const PRINCIPAL = {
  kind: 'HUMAN',
  userId: 'user-1',
  sessionId: 'session-1',
  authVersion: 1,
  scopes: [],
} as V1Principal;

function collection(repositoryId: string): VerificationCollection {
  return {
    schemaVersion: '1.0',
    provider: 'GITHUB_ACTIONS',
    origin: 'PROVIDER_OBSERVED',
    collectedAt: '2026-11-01T00:00:00.000Z',
    repositoryId,
    runId: 'run-1',
    attempt: 1,
    event: 'push',
    headSha: 'a'.repeat(40),
    status: 'completed',
    conclusion: 'success',
    workflowId: 'workflow-1',
    workflowPath: '.github/workflows/ci.yml',
    htmlUrl: 'https://github.example/runs/1',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    latestAttempt: 1,
    identityStable: true,
    completeness: 'COMPLETE',
    jobs: [],
    reports: [],
    issues: [],
  };
}

function observation(id: string, repositoryId: string) {
  return {
    id,
    projectId: PROJECT_ID,
    projectRepositoryId: repositoryId,
    collectedAt: new Date('2026-11-01T00:00:00.000Z'),
    payload: collection(repositoryId),
    payloadDigest: id.padEnd(64, '0'),
  };
}

describe('V1VerificationService.forArtifactSet', () => {
  it('loads shared target data once and reuses it for repeated repositories', async () => {
    const artifactSetFindFirst = vi.fn().mockResolvedValue({
      id: ARTIFACT_SET_ID,
      taskId: 'task-1',
      snapshotId: 'snapshot-1',
      taskGeneration: 3,
      workflowDefinitionRevisionId: 'workflow-revision-1',
      manifestDigest: 'b'.repeat(64),
      artifacts: [
        { projectRepositoryId: REPOSITORY_A, commitSha: 'c'.repeat(40) },
        { projectRepositoryId: REPOSITORY_B, commitSha: 'd'.repeat(40) },
      ],
      items: [],
      task: {
        version: 4,
        generation: 3,
        currentArtifactSetId: ARTIFACT_SET_ID,
        currentSnapshotId: 'snapshot-1',
        instance: {
          definitionRevisionId: 'workflow-revision-1',
          requirement: { generation: 2, currentPrdRevisionId: 'prd-revision-1' },
        },
      },
    });
    const contextSnapshotFindFirst = vi.fn().mockResolvedValue({ requirementGeneration: 2 });
    const projectRepositoryFindMany = vi.fn().mockResolvedValue([
      { id: REPOSITORY_A, externalId: '1001' },
      { id: REPOSITORY_B, externalId: '1002' },
    ]);
    const verificationBindingFindMany = vi.fn().mockResolvedValue([
      {
        id: 'binding-3',
        observationId: 'observation-3',
        artifactSetId: ARTIFACT_SET_ID,
        createdAt: new Date('2026-11-01T00:00:03.000Z'),
        diagnostics: {},
        observation: observation('observation-3', REPOSITORY_A),
      },
      {
        id: 'binding-2',
        observationId: 'observation-2',
        artifactSetId: ARTIFACT_SET_ID,
        createdAt: new Date('2026-11-01T00:00:02.000Z'),
        diagnostics: {},
        observation: observation('observation-2', REPOSITORY_A),
      },
      {
        id: 'binding-1',
        observationId: 'observation-1',
        artifactSetId: ARTIFACT_SET_ID,
        createdAt: new Date('2026-11-01T00:00:01.000Z'),
        diagnostics: {},
        observation: observation('observation-1', REPOSITORY_B),
      },
    ]);
    const tx = {
      artifactSet: { findFirst: artifactSetFindFirst },
      contextSnapshot: { findFirst: contextSnapshotFindFirst },
      projectRepository: { findMany: projectRepositoryFindMany },
      verificationBinding: { findMany: verificationBindingFindMany },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    };
    const authorization = {
      resolveProjectContext: vi.fn().mockResolvedValue(undefined),
      requireScope: vi.fn().mockResolvedValue(undefined),
    };
    const service = new V1VerificationService(
      prisma as unknown as PrismaService,
      authorization as unknown as V1AuthorizationService,
      {} as never,
    );

    const result = await service.forArtifactSet(PRINCIPAL, PROJECT_ID, ARTIFACT_SET_ID);

    expect(result.items).toHaveLength(3);
    expect(artifactSetFindFirst).toHaveBeenCalledTimes(1);
    expect(contextSnapshotFindFirst).toHaveBeenCalledTimes(1);
    expect(projectRepositoryFindMany).toHaveBeenCalledTimes(1);
    expect(projectRepositoryFindMany).toHaveBeenCalledWith({
      where: {
        id: { in: [REPOSITORY_A, REPOSITORY_B] },
        projectId: PROJECT_ID,
        archivedAt: null,
        identityMode: 'PROVIDER',
        adapter: 'GITHUB',
      },
    });
  });
});
