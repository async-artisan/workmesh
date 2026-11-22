import { createHash, randomUUID } from 'node:crypto';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PROTOTYPE_MEDIA_TYPE, prototypeBasisOf } from '@workmesh/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '../../node_modules/.prisma/workmesh-v1-client';
import { actionDigestOf, hashTicketSecret } from '../src/auth/v1-confirmation';
import { hashSecret, randomSecret } from '../src/auth/v1-policy';
import { evaluateSuiteTestDatabase, verifiedTestDatabase } from '../src/common/v1-test-database';

const suite = evaluateSuiteTestDatabase().ok ? describe : describe.skip;
const origin = 'http://127.0.0.1:5173';
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

suite('prototype lifecycle with HTTP and isolated PostgreSQL', () => {
  let db: PrismaClient;
  let app: INestApplication;
  let http: ReturnType<typeof request>;
  let projectId: string;
  const users: string[] = [];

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
  });

  afterAll(async () => {
    try {
      await app?.close();
      if (projectId) {
        await db.reviewDiscussionEntry.deleteMany({ where: { projectId } });
        await db.reviewDiscussion.deleteMany({ where: { projectId } });
        await db.reviewDecision.deleteMany({ where: { projectId } });
        await db.confirmationTicket.deleteMany({ where: { projectId } });
        await db.approvalSlot.deleteMany({ where: { projectId } });
        await db.reviewRequest.deleteMany({ where: { projectId } });
        await db.auditEvent.deleteMany({ where: { projectId } });
        await db.idempotentOperation.deleteMany({ where: { projectId } });
        await db.artifactSetItem.deleteMany({ where: { projectId } });
        await db.artifact.deleteMany({ where: { projectId } });
        await db.artifactSet.deleteMany({ where: { projectId } });
        await db.snapshotResourceRef.deleteMany({ where: { projectId } });
        await db.contextSnapshot.deleteMany({ where: { projectId } });
        await db.principalStamp.deleteMany({ where: { projectId } });
        await db.taskClaim.deleteMany({ where: { projectId } });
        await db.task.deleteMany({ where: { projectId } });
        await db.workflowInstance.deleteMany({ where: { projectId } });
        await db.workflowRevision.deleteMany({ where: { projectId } });
        await db.workflowDefinition.deleteMany({ where: { projectId } });
        await db.requirement.deleteMany({ where: { projectId } });
        await db.documentPublication.deleteMany({ where: { projectId } });
        await db.documentRevision.deleteMany({ where: { projectId } });
        await db.knowledgeDocument.deleteMany({ where: { projectId } });
        await db.knowledgeBaseGrant.deleteMany({ where: { projectId } });
        await db.knowledgeBase.deleteMany({ where: { projectId } });
        await db.agentCredential.deleteMany({ where: { projectId } });
        await db.projectRoleAssignment.deleteMany({ where: { projectId } });
        await db.projectRole.deleteMany({ where: { projectId } });
        await db.projectMember.deleteMany({ where: { projectId } });
        await db.project.deleteMany({ where: { id: projectId } });
      }
      await db?.webSession.deleteMany({ where: { userId: { in: users } } });
      await db?.user.deleteMany({ where: { id: { in: users } } });
    } finally {
      await db?.$disconnect();
      vi.unstubAllEnvs();
    }
  });

  async function human(userId: string) {
    const secret = randomSecret();
    const csrf = randomSecret();
    const expiresAt = new Date(Date.now() + 600_000);
    const session = await db.webSession.create({
      data: {
        userId,
        userAuthVersion: 1,
        tokenHash: hashSecret(secret),
        csrfTokenHash: hashSecret(csrf),
        expiresAt,
        idleExpiresAt: expiresAt,
      },
    });
    return {
      userId,
      sessionId: session.id,
      headers: {
        Cookie: `wm_session=wm_s1.${session.id}.${secret}; wm_csrf=${csrf}`,
        Origin: origin,
        'X-CSRF-Token': csrf,
      },
    };
  }

  async function decide(
    reviewId: string,
    name: string,
    actor: Awaited<ReturnType<typeof human>>,
    decision: 'APPROVE' | 'CHANGES_REQUESTED' = 'APPROVE',
  ) {
    const review = await db.reviewRequest.findUniqueOrThrow({
      where: { id: reviewId },
      include: { approvalSlots: true },
    });
    const slot = review.approvalSlots.find((entry) => entry.slotKey === name)!;
    const comment = decision === 'APPROVE' ? null : '补齐超限提示的交互。';
    const secret = randomSecret();
    const ticket = await db.confirmationTicket.create({
      data: {
        projectId,
        userId: actor.userId,
        webSessionId: actor.sessionId,
        userAuthVersion: 1,
        action: 'REVIEW_DECIDE',
        targetType: 'REVIEW_REQUEST',
        targetId: reviewId,
        expectedVersion: review.version,
        actionDigest: actionDigestOf({
          action: 'REVIEW_DECIDE',
          targetType: 'REVIEW_REQUEST',
          targetId: reviewId,
          projectId,
          expectedVersion: review.version,
          roleSlot: { roleId: slot.requiredRoleId!, approvalSlotId: slot.id },
          payload: { slotId: slot.id, decision, subjectDigest: review.subjectDigest, comment },
        }),
        roleId: slot.requiredRoleId,
        approvalSlotId: slot.id,
        secretHash: hashTicketSecret(secret),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    return http
      .post(`/api/v1/review-requests/${reviewId}/decisions`)
      .set(actor.headers)
      .set('Idempotency-Key', randomUUID())
      .send({
        expectedVersion: review.version,
        slotId: slot.id,
        decision,
        comment,
        confirmation: { ticketId: ticket.id, ticketSecret: secret },
      });
  }

  it('binds verified bytes to the published PRD, reopens on QA rework and preserves the old signed archive', async () => {
    const [productId, qaId, designerId] = await Promise.all(
      ['product', 'qa', 'ui'].map(async (key) => {
        const user = await db.user.create({
          data: { email: `${key}-${randomUUID()}@prototype.test`, passwordHash: 'fixture' },
        });
        users.push(user.id);
        return user.id;
      }),
    );
    projectId = (
      await db.project.create({
        data: { key: randomUUID().slice(0, 6), name: 'Prototype fixture', createdById: productId },
      })
    ).id;
    const roles = await Promise.all(
      [
        ['product', productId!],
        ['qa', qaId!],
        ['ui', designerId!],
      ].map(async ([key, userId]) => {
        const role = await db.projectRole.create({ data: { projectId, key: key!, title: key! } });
        await db.projectMember.create({
          data: { projectId, userId: userId!, role: key === 'product' ? 'OWNER' : 'MEMBER' },
        });
        await db.projectRoleAssignment.create({
          data: { projectId, userId: userId!, roleId: role.id },
        });
        return { slotKey: key!, roleId: role.id, userId: userId! };
      }),
    );
    const [product, qa, designer] = await Promise.all([
      human(productId!),
      human(qaId!),
      human(designerId!),
    ]);
    const requirement = await db.requirement.create({
      data: { projectId, seq: 1, code: 'PROTO-1', title: '导入原型' },
    });
    const kb = await db.knowledgeBase.create({
      data: {
        projectId,
        key: 'product',
        name: 'Product',
        visibility: 'PROJECT',
        publicationApproverUserId: productId!,
      },
    });
    const acceptance = [{ key: 'import-result', text: '查看导入结果', verification: 'DEMO' }];
    async function published(kind: string, basisUnderstandingRevisionId?: string) {
      const doc = await db.knowledgeDocument.create({
        data: { projectId, knowledgeBaseId: kb.id, requirementId: requirement.id, kind },
      });
      const revision = await db.documentRevision.create({
        data: {
          projectId,
          documentId: doc.id,
          seq: 1,
          title: kind,
          mimeType: 'text/markdown',
          bodyBytes: Buffer.from(kind),
          byteLength: kind.length,
          sha256: sha(kind),
          createdById: productId!,
          basisUnderstandingRevisionId,
          ...(kind === 'PRD' ? { acceptance } : {}),
        },
      });
      await db.knowledgeDocument.update({
        where: { id: doc.id },
        data: { currentPublishedRevisionId: revision.id },
      });
      await db.documentPublication.create({
        data: { projectId, documentId: doc.id, revisionId: revision.id, kind: 'PUBLISH' },
      });
      return revision;
    }
    const understanding = await published('UNDERSTANDING');
    const prd = await published('PRD', understanding.id);
    await db.requirement.update({
      where: { id: requirement.id },
      data: { currentUnderstandingRevisionId: understanding.id, currentPrdRevisionId: prd.id },
    });
    const workflow = await db.workflowDefinition.create({
      data: { projectId, workflowKey: 'prototype' },
    });
    const revision = await db.workflowRevision.create({
      data: {
        projectId,
        definitionId: workflow.id,
        revision: 1,
        digest: 'a'.repeat(64),
        compiledRules: {},
        definition: {
          roleSlots: ['product', 'qa'].map((key) => ({
            key,
            roleKey: key,
            kind: 'TASK_ACCEPTANCE',
          })),
          steps: [
            {
              key: 'design',
              kind: 'PRODUCT',
              deps: [],
              outputKinds: ['DESIGN'],
              baselinePolicy: 'PUBLISHED_PRD',
              prototypeRequired: true,
              gates: [{ mode: 'ALL', reviewerSlots: ['product', 'qa'] }],
            },
            { key: 'frontend', deps: ['design'] },
          ],
        },
      },
    });
    const instance = await db.workflowInstance.create({
      data: {
        projectId,
        definitionId: workflow.id,
        definitionRevisionId: revision.id,
        requirementId: requirement.id,
        bindings: { roleSlotBindings: roles.slice(0, 2) },
      },
    });
    const fields = {
      projectId,
      workflowInstanceId: instance.id,
      roleId: roles[2]!.roleId,
      responsibleUserId: designerId!,
    };
    const task = await db.task.create({ data: { ...fields, stepKey: 'design' } });
    const downstream = await db.task.create({ data: { ...fields, stepKey: 'frontend' } });
    const secret = randomSecret();
    const agent = await db.agentCredential.create({
      data: {
        projectId,
        roleId: roles[2]!.roleId,
        userId: designerId,
        name: 'Prototype fixture',
        tokenHash: hashSecret(secret),
        scopes: [
          'task:read',
          'task:claim',
          'task:deliver',
          'context:create',
          'context:read',
          'knowledge:read',
        ],
        userAuthVersion: 1,
        expiresAt: new Date(Date.now() + 600_000),
      },
    });
    const agentPost = (path: string, body: object) =>
      http
        .post(`/api/v1/tasks/${task.id}${path}`)
        .set('Authorization', `Bearer wm_a1.${agent.id}.${secret}`)
        .set('Idempotency-Key', randomUUID())
        .send(body);
    async function prepare() {
      expect((await agentPost('/claims', {})).status).toBe(201);
      const claimed = await db.task.findUniqueOrThrow({ where: { id: task.id } });
      const snapshot = await agentPost('/context-snapshots', {
        claimId: claimed.currentClaimId,
        expectedVersion: claimed.version,
      });
      expect(snapshot.status, String(snapshot.body.error?.message)).toBe(201);
      const { snapshot: view, taskVersion } = snapshot.body.data;
      const basis = prototypeBasisOf(view.id, view.manifest);
      expect(basis).toEqual({ snapshotId: view.id, prdRevisionId: prd.id, prdSha256: prd.sha256 });
      return {
        basis: basis!,
        claimId: claimed.currentClaimId,
        expectedVersion: taskVersion,
        snapshotId: view.id,
      };
    }
    function payload(
      prepared: Awaited<ReturnType<typeof prepare>>,
      label: string,
      mismatch = false,
    ) {
      const { basis, ...context } = prepared;
      const html = Buffer.from(`<!doctype html><html lang="zh"><title>${label}</title></html>`);
      const body = Buffer.from(
        JSON.stringify({
          schemaVersion: '1.0',
          ...basis,
          prototypeSha256: mismatch ? 'b'.repeat(64) : sha(html),
          htmlBase64: html.toString('base64'),
        }),
      );
      return {
        ...context,
        workflowDefinitionRevisionId: revision.id,
        localRunId: label,
        candidateRevisionIds: [],
        items: [
          {
            kind: 'DESIGN',
            schemaVersion: '1.0',
            storage: 'HOSTED',
            mediaType: PROTOTYPE_MEDIA_TYPE,
            sha256: sha(body),
            byteLength: body.length,
            bodyBase64: body.toString('base64'),
            checks: [],
          },
        ],
      };
    }
    const prepared = await prepare();
    const readArchive = (id: string, actor = product) =>
      http.get(`/api/v1/artifact-sets/${id}`).set(actor.headers);
    const generic = payload(prepared, 'generic-design');
    generic.items[0]!.mediaType = 'application/json';
    expect((await agentPost('/artifact-sets', generic)).body.error.message).toBe(
      'PROTOTYPE_REQUIRED',
    );
    const invalid = await agentPost('/artifact-sets', payload(prepared, 'invalid', true));
    expect(invalid.body.error.message).toBe('PROTOTYPE_BUNDLE_OR_BINDING_INVALID');
    const staleRequest = payload(
      { ...prepared, basis: { ...prepared.basis, prdRevisionId: randomUUID() } },
      'wrong-prd',
    );
    expect((await agentPost('/artifact-sets', staleRequest)).status).toBe(422);
    await db.knowledgeBase.update({ where: { id: kb.id }, data: { visibility: 'RESTRICTED' } });
    const revoked = await agentPost('/artifact-sets', payload(prepared, 'no-prd-read'));
    expect(revoked.status).toBe(404);
    expect(revoked.body.error.message).toBe('PROTOTYPE_NOT_READABLE');
    await db.knowledgeBase.update({ where: { id: kb.id }, data: { visibility: 'PROJECT' } });
    expect(await db.artifactSet.count({ where: { taskId: task.id } })).toBe(0);
    const first = await agentPost('/artifact-sets', payload(prepared, 'prototype-one'));
    expect(first.status, String(first.body.error?.message)).toBe(201);
    const { artifactSet: one, reviewRequestId: firstReview } = first.body.data;
    const blockersUrl = `/api/v1/workbench/projects/${projectId}/blockers`;
    const workbenchUrl = `/api/v1/workbench?projectId=${projectId}`;
    const pending = await http.get(blockersUrl).set(product.headers);
    expect(pending.status).toBe(200);
    expect(pending.body.data.items).toContainEqual(
      expect.objectContaining({
        taskId: task.id,
        reason: 'REVIEW_PENDING',
        targetId: firstReview,
        waitingSlots: expect.arrayContaining([
          { key: 'qa', role: 'qa', assignee: expect.any(String) },
        ]),
        downstream: { total: 1, examples: [{ taskId: downstream.id, step: 'frontend' }] },
      }),
    );
    expect((await http.get(workbenchUrl).set(designer.headers)).body.data.followups).toContainEqual(
      expect.objectContaining({
        taskId: task.id,
        targetId: firstReview,
        kind: 'REVIEW_WAIT',
        actionable: false,
      }),
    );
    const discussion = await http
      .post(`/api/v1/review-requests/${firstReview}/discussions`)
      .set(qa.headers)
      .set('Idempotency-Key', randomUUID())
      .send({ title: '超限提示', body: '请补齐超限提示。' });
    expect(discussion.status).toBe(201);
    expect((await readArchive(one.id)).body.data.prototype).toMatchObject({
      applicability: 'CURRENT',
      prdDocumentId: prd.documentId,
      prdRevisionId: prd.id,
    });
    const firstItem = one.artifacts[0];
    const downloaded = await http
      .get(`/api/v1/artifact-sets/${one.id}/artifacts/${firstItem.id}/content`)
      .set(qa.headers);
    expect(downloaded.status).toBe(200);
    expect(downloaded.body.data).toMatchObject({
      mediaType: PROTOTYPE_MEDIA_TYPE,
      text: null,
      sha256: firstItem.sha256,
    });
    expect(sha(Buffer.from(downloaded.body.data.bodyBase64, 'base64'))).toBe(firstItem.sha256);
    expect((await decide(firstReview, 'product', product)).status).toBe(201);
    expect((await db.reviewRequest.findUniqueOrThrow({ where: { id: firstReview } })).status).toBe(
      'OPEN',
    );
    expect((await decide(firstReview, 'qa', qa, 'CHANGES_REQUESTED')).status).toBe(201);
    expect((await http.get(workbenchUrl).set(designer.headers)).body.data.followups).toContainEqual(
      expect.objectContaining({
        taskId: task.id,
        targetId: firstReview,
        kind: 'REWORK',
        actionable: true,
      }),
    );
    expect((await readArchive(one.id)).body.data.prototype.applicability).toBe('HISTORICAL');
    expect(await db.reviewDecision.count({ where: { reviewRequestId: firstReview } })).toBe(2);
    expect((await db.task.findUniqueOrThrow({ where: { id: downstream.id } })).generation).toBe(
      downstream.generation + 1,
    );

    const next = await prepare();
    const oldBundle = {
      ...payload(next, 'prototype-two'),
      items: payload(prepared, 'prototype-one').items,
    };
    expect((await agentPost('/artifact-sets', oldBundle)).status).toBe(422);
    const second = await agentPost('/artifact-sets', payload(next, 'prototype-two'));
    expect(second.status, String(second.body.error?.message)).toBe(201);
    const { artifactSet: two, reviewRequestId: secondReview } = second.body.data;
    const reworkContext = (id: string) =>
      http.get(`/api/v1/review-requests/${id}/discussions/rework-context`).set(qa.headers);
    const rework = await reworkContext(secondReview);
    expect(rework.status).toBe(200);
    expect(rework.body.data).toMatchObject({
      reviewId: secondReview,
      previousReviewId: firstReview,
      previousGeneration: one.taskGeneration,
      currentGeneration: two.taskGeneration,
      changedArtifactKinds: ['DESIGN'],
      acceptanceChanges: [],
      requests: [{ slotKey: 'qa', comment: '补齐超限提示的交互。' }],
      responses: [],
    });
    expect((await reworkContext(firstReview)).body.data).toBeNull();
    const reply = await http
      .post(
        `/api/v1/review-requests/${secondReview}/discussions/${discussion.body.data.discussionId}/entries`,
      )
      .set(designer.headers)
      .set('Idempotency-Key', randomUUID())
      .send({
        kind: 'REPLY',
        expectedVersion: 1,
        body: '已补充提示，待重新检查。',
        addressedInReviewId: secondReview,
      });
    expect(reply.status).toBe(201);
    expect((await reworkContext(secondReview)).body.data).toMatchObject({
      responses: [{ title: '超限提示', excerpt: '已补充提示，待重新检查。' }],
      unresolvedCount: 1,
    });
    expect((await readArchive(two.id)).body.data.prototype.prototypeSha256).not.toBe(
      (await readArchive(one.id)).body.data.prototype.prototypeSha256,
    );
    await db.knowledgeDocument.update({
      where: { id: prd.documentId },
      data: { currentPublishedRevisionId: null },
    });
    expect((await decide(secondReview, 'product', product)).body.error.message).toBe(
      'PROTOTYPE_EVIDENCE_STALE',
    );
    await db.knowledgeDocument.update({
      where: { id: prd.documentId },
      data: { currentPublishedRevisionId: prd.id },
    });
    expect((await decide(secondReview, 'product', product)).status).toBe(201);
    expect((await db.task.findUniqueOrThrow({ where: { id: task.id } })).executionStatus).toBe(
      'REVIEW_PENDING',
    );
    await db.knowledgeBase.update({ where: { id: kb.id }, data: { visibility: 'RESTRICTED' } });
    expect((await decide(secondReview, 'qa', qa)).body.error.message).toBe(
      'PROTOTYPE_NOT_READABLE',
    );
    expect(await db.reviewDecision.count({ where: { reviewRequestId: secondReview } })).toBe(1);
    await db.knowledgeBase.update({ where: { id: kb.id }, data: { visibility: 'PROJECT' } });
    expect((await decide(secondReview, 'qa', qa)).status).toBe(201);
    expect((await db.task.findUniqueOrThrow({ where: { id: task.id } })).executionStatus).toBe(
      'DONE',
    );
    expect((await readArchive(two.id)).body.data.prototype.applicability).toBe('CURRENT');
    expect(
      (await http.get(`/api/v1/review-requests/${secondReview}`).set(qa.headers)).body.data.status,
    ).toBe('APPROVED');

    await db.knowledgeBase.update({ where: { id: kb.id }, data: { visibility: 'RESTRICTED' } });
    expect((await readArchive(two.id, qa)).body.data.prototype).toBeNull();
    expect((await reworkContext(secondReview)).body.data.acceptanceChanges).toBeNull();
    expect(
      (
        await http
          .get(`/api/v1/artifact-sets/${two.id}/artifacts/${two.artifacts[0].id}/content`)
          .set(qa.headers)
      ).status,
    ).toBe(404);

    await db.knowledgeBase.update({ where: { id: kb.id }, data: { visibility: 'PROJECT' } });
    const newerBody = Buffer.from('Revised PRD for a different acceptance scope');
    const newer = await db.documentRevision.create({
      data: {
        projectId,
        documentId: prd.documentId,
        seq: 2,
        title: 'New PRD',
        mimeType: 'text/markdown',
        bodyBytes: newerBody,
        byteLength: newerBody.length,
        sha256: sha(newerBody),
        createdById: productId!,
        basisUnderstandingRevisionId: understanding.id,
        acceptance: [{ key: 'new-only', text: '新版验收口径', verification: 'TEST' }],
      },
    });
    await db.documentPublication.create({
      data: { projectId, documentId: prd.documentId, revisionId: newer.id, kind: 'PUBLISH' },
    });
    await db.knowledgeDocument.update({
      where: { id: prd.documentId },
      data: { currentPublishedRevisionId: newer.id },
    });
    await db.requirement.update({
      where: { id: requirement.id },
      data: { currentPrdRevisionId: newer.id },
    });
    const metadataUrl = `/api/v1/documents/${prd.documentId}/revisions/${prd.id}/metadata`;
    expect((await http.get(metadataUrl).set(qa.headers)).status).toBe(404);
    expect((await readArchive(two.id, qa)).body.data.prototype).toMatchObject({
      applicability: 'HISTORICAL',
      prdRevisionId: prd.id,
      prdSha256: prd.sha256,
      prdAcceptance: acceptance,
    });
    const closed = await http.get(`/api/v1/review-requests/${secondReview}`).set(qa.headers);
    expect(closed.body.data.status).toBe('APPROVED');
    expect(closed.body.data.decisions).toHaveLength(2);
    await db.knowledgeBase.update({ where: { id: kb.id }, data: { visibility: 'RESTRICTED' } });
    expect((await readArchive(two.id, qa)).body.data.prototype).toBeNull();
  });
});
