import { randomUUID } from 'node:crypto';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ClarificationProposal } from '@workmesh/shared';
import { PrismaClient } from '../../node_modules/.prisma/workmesh-v1-client';
import { hashSecret, randomSecret } from '../src/auth/v1-policy';
import { evaluateSuiteTestDatabase, verifiedTestDatabase } from '../src/common/v1-test-database';

const suite = evaluateSuiteTestDatabase().ok ? describe : describe.skip;
const origin = 'http://127.0.0.1:5173';
const path = (taskId: string) => `/api/v1/tasks/${taskId}/clarifications`;

suite('task clarifications through HTTP and isolated PostgreSQL', () => {
  let db: PrismaClient;
  let app: INestApplication;
  let http: ReturnType<typeof request>;
  let projectId: string;
  let ownerId: string;
  let developerId: string;
  let roleId: string;
  let credentialId: string;
  let definitionId: string;
  let revisionId: string;
  let bearer: string;
  let ownerHeaders: Record<string, string>;
  let memberHeaders: Record<string, string>;
  const otherProjectIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    const target = verifiedTestDatabase();
    vi.stubEnv('WORKMESH_V1_DATABASE_URL', target.url);
    vi.stubEnv('WORKMESH_COOKIE_MODE', 'LOCAL_INSECURE');
    vi.stubEnv('WORKMESH_PUBLIC_ORIGIN', origin);
    db = new PrismaClient({ datasources: { db: { url: target.url } } });
    expect(await db.$queryRaw`SELECT current_database() AS name`).toEqual([
      { name: target.database },
    ]);
    const { AppModule } = await import('../src/app.module');
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.listen(0, '127.0.0.1');
    http = request(app.getHttpServer());

    const user = () =>
      db.user.create({
        data: { email: `${randomUUID()}@clarification.test`, passwordHash: 'fixture' },
      });
    ownerId = (await user()).id;
    developerId = (await user()).id;
    ownerHeaders = await session(ownerId);
    memberHeaders = await session(developerId);
    projectId = (
      await db.project.create({
        data: {
          key: randomUUID().slice(0, 6),
          name: 'Clarification fixture',
          createdById: ownerId,
        },
      })
    ).id;
    roleId = (await db.projectRole.create({ data: { projectId, key: 'dev', title: 'Developer' } }))
      .id;
    await db.projectMember.createMany({
      data: [
        { projectId, userId: ownerId, role: 'OWNER' },
        { projectId, userId: developerId, role: 'MEMBER' },
      ],
    });
    await db.projectRoleAssignment.create({ data: { projectId, userId: developerId, roleId } });
    const secret = randomSecret();
    credentialId = (
      await db.agentCredential.create({
        data: {
          projectId,
          roleId,
          userId: developerId,
          name: 'Clarification fixture',
          tokenHash: hashSecret(secret),
          scopes: ['task:read', 'task:claim', 'task:deliver', 'clarification:write'],
          userAuthVersion: 1,
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        },
      })
    ).id;
    bearer = `Bearer wm_a1.${credentialId}.${secret}`;
    definitionId = (
      await db.workflowDefinition.create({ data: { projectId, workflowKey: 'clarifications' } })
    ).id;
    revisionId = (
      await db.workflowRevision.create({
        data: {
          projectId,
          definitionId,
          revision: 1,
          digest: 'a'.repeat(64),
          compiledRules: {},
          definition: {
            steps: [
              { key: 'upstream', deps: [], baselinePolicy: 'NONE' },
              { key: 'implementation', deps: ['upstream'], baselinePolicy: 'NONE' },
              { key: 'published', deps: ['upstream'], baselinePolicy: 'PUBLISHED_PRD' },
            ],
          },
        },
      })
    ).id;
  });

  afterAll(async () => {
    try {
      await app?.close();
      if (projectId) {
        await db.idempotentOperation.deleteMany({ where: { projectId } });
        await db.auditEvent.deleteMany({ where: { projectId } });
        await db.clarificationResponse.deleteMany({ where: { clarification: { projectId } } });
        await db.clarification.deleteMany({ where: { projectId } });
        await db.contextSnapshot.deleteMany({ where: { projectId } });
        await db.principalStamp.deleteMany({ where: { projectId } });
        await db.taskClaim.deleteMany({ where: { projectId } });
        await db.task.deleteMany({ where: { projectId } });
        await db.workflowInstance.deleteMany({ where: { projectId } });
        await db.workflowRevision.deleteMany({ where: { projectId } });
        await db.workflowDefinition.deleteMany({ where: { projectId } });
        await db.requirement.deleteMany({ where: { projectId } });
        await db.documentRevision.deleteMany({ where: { projectId } });
        await db.knowledgeDocument.deleteMany({ where: { projectId } });
        await db.knowledgeBase.deleteMany({ where: { projectId } });
        await db.agentCredential.deleteMany({ where: { projectId } });
        await db.projectRoleAssignment.deleteMany({ where: { projectId } });
        await db.projectRole.deleteMany({ where: { projectId } });
        await db.projectMember.deleteMany({ where: { projectId } });
        await db.project.delete({ where: { id: projectId } });
      }
      if (otherProjectIds.length) {
        const scope = { projectId: { in: otherProjectIds } };
        await db.agentCredential.deleteMany({ where: scope });
        await db.projectRole.deleteMany({ where: scope });
        await db.project.deleteMany({ where: { id: { in: otherProjectIds } } });
      }
      const users = [ownerId, developerId].filter(Boolean);
      if (users.length) {
        await db.webSession.deleteMany({ where: { userId: { in: users } } });
        await db.user.deleteMany({ where: { id: { in: users } } });
      }
    } finally {
      await db?.$disconnect();
      vi.unstubAllEnvs();
    }
  });

  async function session(userId: string) {
    const secret = randomSecret();
    const csrf = randomSecret();
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
    const { id } = await db.webSession.create({
      data: {
        userId,
        tokenHash: hashSecret(secret),
        csrfTokenHash: hashSecret(csrf),
        userAuthVersion: 1,
        expiresAt,
        idleExpiresAt: expiresAt,
      },
    });
    return {
      Cookie: `wm_session=wm_s1.${id}.${secret}; wm_csrf=${csrf}`,
      'X-CSRF-Token': csrf,
      Origin: origin,
    };
  }

  async function fixture(stepKey = 'implementation') {
    const number = ++seq;
    const requirement = await db.requirement.create({
      data: { projectId, seq: number, code: `CL-${number}`, title: 'Clarification' },
    });
    const instance = await db.workflowInstance.create({
      data: {
        projectId,
        definitionId,
        definitionRevisionId: revisionId,
        requirementId: requirement.id,
      },
    });
    const fields = {
      projectId,
      workflowInstanceId: instance.id,
      roleId,
      responsibleUserId: developerId,
    };
    const upstream = await db.task.create({
      data: { ...fields, stepKey: 'upstream', executionStatus: 'DONE' },
    });
    const task = await db.task.create({ data: { ...fields, stepKey } });
    const claimed = await http
      .post(`/api/v1/tasks/${task.id}/claims`)
      .set('Authorization', bearer)
      .set('Idempotency-Key', randomUUID())
      .send({});
    expect(claimed.status).toBe(201);
    const current = await db.task.findUniqueOrThrow({ where: { id: task.id } });
    expect(current.currentClaimId).toBeTruthy();
    const proposal: ClarificationProposal = {
      claimId: current.currentClaimId!,
      expectedTaskVersion: current.version,
      expectedTaskGeneration: current.generation,
      question: '应沿用原行为吗？确认规则后可继续。',
      blocksTask: true,
    };
    return { task: current, requirement, upstream, proposal };
  }

  function ask(taskId: string, proposal: ClarificationProposal, key = randomUUID()) {
    return http
      .post(path(taskId))
      .set('Authorization', bearer)
      .set('Idempotency-Key', key)
      .send(proposal);
  }

  function setWorkStatus(
    taskId: string,
    claimId: string,
    workStatus: 'ACTIVE' | 'PAUSED' = 'ACTIVE',
  ) {
    return http
      .post(`/api/v1/tasks/${taskId}/work-status`)
      .set('Authorization', bearer)
      .set('Idempotency-Key', randomUUID())
      .send({ claimId, workStatus });
  }

  function answer(
    taskId: string,
    id: string,
    taskVersion: number,
    expectedVersion: number,
    decision: 'CONFIRM' | 'DEFER' = 'CONFIRM',
    key = randomUUID(),
  ) {
    return http
      .post(`${path(taskId)}/${id}/responses`)
      .set(ownerHeaders)
      .set('Idempotency-Key', key)
      .send({
        expectedVersion,
        expectedTaskVersion: taskVersion,
        decision,
        body: '沿用现有规则。',
      });
  }

  async function attachSnapshot(f: Awaited<ReturnType<typeof fixture>>) {
    const stamp = await db.principalStamp.create({
      data: {
        kind: 'AGENT',
        projectId,
        userId: developerId,
        agentCredentialId: credentialId,
        userAuthVersion: 1,
        scopeSnapshot: [],
      },
    });
    const snapshot = await db.contextSnapshot.create({
      data: {
        projectId,
        taskId: f.task.id,
        requirementId: f.requirement.id,
        requirementGeneration: f.requirement.generation,
        taskGeneration: f.task.generation,
        claimId: f.proposal.claimId,
        workflowDefinitionRevisionId: revisionId,
        createdByStampId: stamp.id,
        manifest: {},
        manifestDigest: 'b'.repeat(64),
      },
    });
    await db.task.update({ where: { id: f.task.id }, data: { currentSnapshotId: snapshot.id } });
    return snapshot.id;
  }

  it('blocks an exact claim, records HUMAN deferral and confirmation, restores once, and keeps the history', async () => {
    const f = await fixture();
    const snapshotId = await attachSnapshot(f);
    const proposal = { ...f.proposal, snapshotId, dependsOnTaskId: f.upstream.id };
    const key = randomUUID();
    const created = await ask(f.task.id, proposal, key);
    expect(created.status).toBe(201);
    const result = created.body.data;
    const { clarificationId: id, taskVersion } = result;
    expect(result).toMatchObject({ taskWorkStatus: 'BLOCKED', version: 1, replayed: false });
    expect(
      (await db.task.findUniqueOrThrow({ where: { id: f.task.id } })).clarificationBlockId,
    ).toBe(id);
    expect(
      (await ask(f.task.id, { ...proposal, question: 'Different intent' }, key)).body.error.code,
    ).toBe('IDEMPOTENCY_CONFLICT');
    const listed = await http.get(path(f.task.id)).set('Authorization', bearer);
    expect(listed.status).toBe(200);
    expect(listed.body.data).toMatchObject({
      canRespond: false,
      items: [{ id, snapshotId, dependsOnTaskId: f.upstream.id, status: 'OPEN' }],
    });
    const workbenchUrl = `/api/v1/workbench?projectId=${projectId}`;
    const ownerWorkbench = await http.get(workbenchUrl).set(ownerHeaders);
    expect(ownerWorkbench.status).toBe(200);
    expect(ownerWorkbench.body.data.followups).toContainEqual(
      expect.objectContaining({
        kind: 'CLARIFICATION',
        targetId: id,
        taskId: f.task.id,
        actionable: true,
      }),
    );
    const developerWorkbench = await http.get(workbenchUrl).set(await session(developerId));
    expect(developerWorkbench.body.data.followups).toContainEqual(
      expect.objectContaining({
        kind: 'CLARIFICATION',
        targetId: id,
        actionable: false,
      }),
    );
    const focused = await http.get(`${path(f.task.id)}?focus=${id}`).set(ownerHeaders);
    expect(focused.status).toBe(200);
    expect(focused.body.data.items.map((item: { id: string }) => item.id)).toEqual([id]);
    const blockersUrl = `/api/v1/workbench/projects/${projectId}/blockers`;
    const blockedProject = await http.get(blockersUrl).set(ownerHeaders);
    expect(blockedProject.status).toBe(200);
    expect(blockedProject.body.data.items).toContainEqual(
      expect.objectContaining({
        taskId: f.task.id,
        reason: 'CLARIFICATION_PENDING',
        targetId: id,
        since: expect.any(String),
        requirement: { code: f.requirement.code, title: f.requirement.title },
      }),
    );
    expect((await http.get(blockersUrl).set(await session(developerId))).status).toBe(403);
    expect((await http.get(`${path(f.upstream.id)}?focus=${id}`).set(ownerHeaders)).status).toBe(
      404,
    );

    const deferred = await answer(f.task.id, id, taskVersion, 1, 'DEFER');
    expect(deferred.status).toBe(201);
    expect(deferred.body.data).toMatchObject({
      version: 2,
      taskWorkStatus: 'BLOCKED',
      restoration: 'UNCHANGED',
    });
    expect((await answer(f.task.id, id, taskVersion, 1)).body.error.code).toBe('VERSION_CONFLICT');
    const confirmKey = randomUUID();
    const confirmed = await answer(f.task.id, id, taskVersion, 2, 'CONFIRM', confirmKey);
    expect(confirmed.status).toBe(201);
    expect(confirmed.body.data).toMatchObject({
      version: 3,
      restoration: 'RESUMED',
      taskWorkStatus: 'ACTIVE',
      taskGeneration: f.task.generation,
    });
    expect((await http.get(workbenchUrl).set(ownerHeaders)).body.data.followups).not.toContainEqual(
      expect.objectContaining({ targetId: id }),
    );
    expect((await http.get(blockersUrl).set(ownerHeaders)).body.data.items).not.toContainEqual(
      expect.objectContaining({ taskId: f.task.id }),
    );
    expect((await answer(f.task.id, id, taskVersion, 2, 'CONFIRM', confirmKey)).body.data).toEqual({
      ...confirmed.body.data,
      replayed: true,
    });
    expect(await db.task.findUniqueOrThrow({ where: { id: f.task.id } })).toMatchObject({
      workStatus: 'ACTIVE',
      clarificationBlockId: null,
      currentClaimId: f.proposal.claimId,
    });

    const history = await http.get(`${path(f.task.id)}/${id}/responses`).set(ownerHeaders);
    expect(history.status).toBe(200);
    expect(history.body.data.items).toMatchObject([
      { version: 3, decision: 'CONFIRM', author: { kind: 'HUMAN', userId: ownerId } },
      { version: 2, decision: 'DEFER', author: { kind: 'HUMAN', userId: ownerId } },
    ]);
    expect(
      await db.auditEvent.count({
        where: { projectId, targetId: id, targetType: 'CLARIFICATION' },
      }),
    ).toBe(3);
  });

  it('replays concurrent same-key non-blocking proposals without creating duplicates', async () => {
    const { task, proposal } = await fixture();
    const key = randomUUID();
    const results = await Promise.all([
      ask(task.id, { ...proposal, blocksTask: false }, key),
      ask(task.id, { ...proposal, blocksTask: false }, key),
    ]);
    expect(results.map((response) => response.status)).toEqual([201, 201]);
    expect(results.map((response) => response.body.data.replayed).sort()).toEqual([false, true]);
    expect(results[0].body.data.clarificationId).toBe(results[1].body.data.clarificationId);
    expect(await db.clarification.count({ where: { taskId: task.id } })).toBe(1);
    expect(await db.task.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({
      workStatus: 'ACTIVE',
      version: task.version,
    });
  });

  it('does not bypass outstanding questions, including when confirming them out of order', async () => {
    const { task, proposal } = await fixture();
    const race = await Promise.all([ask(task.id, proposal), ask(task.id, proposal)]);
    expect(race.map((response) => response.status).sort()).toEqual([201, 409]);
    const first = race.find((response) => response.status === 201)!.body.data;
    const second = (
      await ask(task.id, {
        ...proposal,
        expectedTaskVersion: first.taskVersion,
        question: '还有另一条规则待确认。',
      })
    ).body.data;
    expect(second.taskVersion).toBe(first.taskVersion + 1);
    const manual = await setWorkStatus(task.id, proposal.claimId);
    expect(manual.status).toBe(409);
    expect(manual.body.error.message).toBe('TASK_CLARIFICATION_PENDING');
    expect(
      (await answer(task.id, first.clarificationId, second.taskVersion, 1)).body.data.restoration,
    ).toBe('PENDING');
    expect(
      (await answer(task.id, second.clarificationId, second.taskVersion, 1)).body.data.restoration,
    ).toBe('RESUMED');
  });

  it.each(['existing block', 'manual pause', 'stale baseline', 'predecessor paused'])(
    'records the answer but leaves %s in place',
    async (condition) => {
      const f = await fixture();
      if (condition === 'existing block')
        await db.task.update({ where: { id: f.task.id }, data: { workStatus: 'BLOCKED' } });
      const created = await ask(f.task.id, f.proposal);
      expect(created.status).toBe(201);
      const { taskVersion, clarificationId } = created.body.data;
      if (condition === 'manual pause') {
        const manual = await setWorkStatus(f.task.id, f.proposal.claimId, 'PAUSED');
        expect(manual.status).toBe(201);
      }
      if (condition === 'stale baseline')
        await db.requirement.update({
          where: { id: f.requirement.id },
          data: { generation: { increment: 1 } },
        });
      if (condition === 'predecessor paused')
        await db.task.update({ where: { id: f.upstream.id }, data: { workStatus: 'PAUSED' } });
      const stale = await answer(f.task.id, clarificationId, taskVersion + 10, 1);
      expect(stale.body.error.code).toBe('VERSION_CONFLICT');
      const current = await db.task.findUniqueOrThrow({ where: { id: f.task.id } });
      const response = await answer(f.task.id, clarificationId, current.version, 1);
      expect(response.status).toBe(201);
      expect(response.body.data.restoration).toBe(
        condition === 'stale baseline'
          ? 'BASELINE_STALE'
          : condition === 'predecessor paused'
            ? 'DEPENDENCIES'
            : 'OTHER_BLOCK',
      );
      expect(await db.task.findUniqueOrThrow({ where: { id: f.task.id } })).toMatchObject({
        workStatus: current.workStatus,
        version: current.version,
      });
      expect(
        await db.clarification.findUniqueOrThrow({ where: { id: clarificationId } }),
      ).toMatchObject({ status: 'CONFIRMED', version: 2 });

      if (condition === 'predecessor paused') {
        const stillBlocked = await setWorkStatus(f.task.id, f.proposal.claimId);
        expect(stillBlocked.status).toBe(409);
        expect(stillBlocked.body.error.message).toBe('TASK_DEPENDENCIES_NOT_DONE');
        await db.task.update({ where: { id: f.upstream.id }, data: { workStatus: 'ACTIVE' } });
        expect((await setWorkStatus(f.task.id, f.proposal.claimId)).status).toBe(201);
        expect(await db.task.findUniqueOrThrow({ where: { id: f.task.id } })).toMatchObject({
          workStatus: 'ACTIVE',
          clarificationBlockId: null,
          currentClaimId: f.proposal.claimId,
        });
        expect(await db.clarificationResponse.count({ where: { clarificationId } })).toBe(1);
      }
    },
  );

  it.each([true, false])(
    'rechecks the PUBLISHED_PRD baseline (published: %s)',
    async (published) => {
      const f = await fixture('published');
      const kb = await db.knowledgeBase.create({
        data: {
          projectId,
          key: `baseline-${seq}`,
          name: 'Baseline',
          visibility: 'PROJECT',
          publicationApproverUserId: ownerId,
        },
      });
      async function revision(kind: string, basisUnderstandingRevisionId?: string) {
        const document = await db.knowledgeDocument.create({
          data: { projectId, knowledgeBaseId: kb.id, requirementId: f.requirement.id, kind },
        });
        const { id } = await db.documentRevision.create({
          data: {
            projectId,
            documentId: document.id,
            seq: 1,
            title: kind,
            mimeType: 'text/plain',
            bodyBytes: Buffer.from(kind),
            byteLength: kind.length,
            sha256: 'c'.repeat(64),
            createdById: ownerId,
            basisUnderstandingRevisionId,
          },
        });
        if (kind === 'UNDERSTANDING' || published)
          await db.knowledgeDocument.update({
            where: { id: document.id },
            data: { currentPublishedRevisionId: id },
          });
        return id;
      }
      const currentUnderstandingRevisionId = await revision('UNDERSTANDING');
      const currentPrdRevisionId = await revision('PRD', currentUnderstandingRevisionId);
      await db.requirement.update({
        where: { id: f.requirement.id },
        data: { currentUnderstandingRevisionId, currentPrdRevisionId },
      });

      const created = await ask(f.task.id, f.proposal);
      expect(created.status).toBe(201);
      const { clarificationId, taskVersion } = created.body.data;
      const response = await answer(f.task.id, clarificationId, taskVersion, 1);
      expect(response.status).toBe(201);
      expect(response.body.data).toMatchObject({
        restoration: published ? 'RESUMED' : 'BASELINE_STALE',
        taskWorkStatus: published ? 'ACTIVE' : 'BLOCKED',
      });

      if (!published) {
        const rejected = await setWorkStatus(f.task.id, f.proposal.claimId);
        expect(rejected.status).toBe(409);
        expect(rejected.body.error.code).toBe('BASELINE_STALE');
        expect((await setWorkStatus(f.task.id, f.proposal.claimId, 'PAUSED')).status).toBe(201);
        expect((await setWorkStatus(f.task.id, f.proposal.claimId)).body.error.code).toBe(
          'BASELINE_STALE',
        );
        expect(await db.task.findUniqueOrThrow({ where: { id: f.task.id } })).toMatchObject({
          workStatus: 'PAUSED',
          currentClaimId: f.proposal.claimId,
        });
      }
    },
  );

  it('rejects unrelated references, spoofed input, unauthorized responses and a historical generation', async () => {
    const f = await fixture();
    const other = await fixture();
    const snapshotId = await attachSnapshot(other);
    expect((await ask(f.task.id, { ...f.proposal, snapshotId })).body.error.message).toBe(
      'CLARIFICATION_SNAPSHOT_INVALID',
    );
    expect(
      (await ask(f.task.id, { ...f.proposal, dependsOnTaskId: other.upstream.id })).body.error
        .message,
    ).toBe('CLARIFICATION_DEPENDENCY_INVALID');
    expect(
      (await ask(f.task.id, { ...f.proposal, expectedTaskGeneration: f.task.generation + 1 }))
        .status,
    ).toBe(409);
    expect((await ask(f.task.id, { ...f.proposal, question: '  ' })).status).toBe(422);
    const extra = { ...f.proposal, canRespond: true };
    expect((await ask(f.task.id, extra)).status).toBe(400);
    const created = await ask(f.task.id, f.proposal);
    expect(created.status).toBe(201);
    const { taskVersion, clarificationId } = created.body.data;
    const answerBody = {
      expectedVersion: 1,
      expectedTaskVersion: taskVersion,
      decision: 'CONFIRM',
      body: 'Answer',
    };
    const route = `${path(f.task.id)}/${clarificationId}/responses`;
    const post = () => http.post(route).set('Idempotency-Key', randomUUID()).send(answerBody);
    expect((await post().set('Authorization', bearer)).status).toBe(403);
    expect((await post().set(memberHeaders)).status).toBe(403);
    expect((await post().set(ownerHeaders).unset('X-CSRF-Token')).status).toBe(403);
    expect(
      (await http.get(`${path(other.task.id)}/${clarificationId}/responses`).set(ownerHeaders))
        .status,
    ).toBe(404);
    const unrelatedProject = await db.project.create({
      data: { key: randomUUID().slice(0, 6), name: 'Foreign fixture', createdById: ownerId },
    });
    otherProjectIds.push(unrelatedProject.id);
    // Cross-project authorization is checked before inspecting the targeted clarification.
    const foreignSecret = randomSecret();
    const agentOfAnotherProject = await db.agentCredential.create({
      data: {
        projectId: unrelatedProject.id,
        roleId: (
          await db.projectRole.create({
            data: { projectId: unrelatedProject.id, key: 'dev', title: 'Foreign role' },
          })
        ).id,
        userId: developerId,
        name: 'Foreign fixture',
        tokenHash: hashSecret(foreignSecret),
        scopes: ['task:read'],
        userAuthVersion: 1,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });
    expect(
      (
        await http
          .get(path(f.task.id))
          .set('Authorization', `Bearer wm_a1.${agentOfAnotherProject.id}.${foreignSecret}`)
      ).status,
    ).toBe(404);

    await db.task.update({
      where: { id: f.task.id },
      data: { generation: { increment: 1 }, version: { increment: 1 } },
    });
    const stale = await answer(f.task.id, clarificationId, taskVersion + 1, 1);
    expect(stale.status).toBe(409);
    expect(stale.body.error.message).toBe('CLARIFICATION_TASK_GENERATION_CHANGED');
    expect(await db.clarificationResponse.count({ where: { clarificationId } })).toBe(0);
  });
});
