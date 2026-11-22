import { randomUUID } from 'node:crypto';
import type { Principal } from '@workmesh/shared';
import { describe, expect, it } from 'vitest';
import { PrismaClient } from '../../node_modules/.prisma/workmesh-v1-client';
import { V1AuthorizationService } from '../src/auth/v1-authorization';
import { V1AuthorizationPrismaRepository } from '../src/auth/v1-authorization.prisma-repository';
import { evaluateSuiteTestDatabase, verifiedTestDatabase } from '../src/common/v1-test-database';
import type { PrismaService } from '../src/prisma/prisma.service';
import { RequirementsService } from '../src/projects/requirements.service';

const suite = evaluateSuiteTestDatabase().ok ? describe : describe.skip;

suite('PostgreSQL requirement sequence', () => {
  it('allocates consecutive numbers and issues only one requirement per creation key', async () => {
    const target = verifiedTestDatabase();
    const db = new PrismaClient({ datasources: { db: { url: target.url } } });
    let userId: string | undefined;
    let projectId: string | undefined;
    try {
      const [identity] = await db.$queryRaw<
        Array<{ database: string; user: string; schema: string }>
      >`
        SELECT current_database() AS database, current_user AS "user", current_schema() AS schema
      `;
      expect(identity).toMatchObject({
        database: target.database,
        user: target.user,
        schema: target.schema,
      });

      const user = await db.user.create({
        data: { email: `${randomUUID()}@requirement-sequence.test`, passwordHash: 'fixture' },
      });
      userId = user.id;
      const project = await db.project.create({
        data: {
          key: randomUUID().slice(0, 6).toUpperCase(),
          name: 'Requirement sequence fixture',
          createdById: user.id,
        },
      });
      projectId = project.id;
      await db.projectMember.create({ data: { projectId, userId, role: 'OWNER' } });
      const existing = { seq: 4, code: `${project.key}-004` };
      await db.requirement.create({
        data: { projectId, ...existing, title: 'Existing requirement' },
      });

      const prisma = db as PrismaService;
      const authorization = new V1AuthorizationService(new V1AuthorizationPrismaRepository(prisma));
      const service = new RequirementsService(prisma, authorization);
      const principal: Principal = { kind: 'HUMAN', userId, scopes: [] };
      const expected = Array.from({ length: 8 }, (_, index) => {
        const seq = existing.seq + index + 1;
        return { seq, code: `${project.key}-${String(seq).padStart(3, '0')}` };
      });
      const results = await Promise.allSettled(
        expected.map(({ seq }) =>
          service.create(principal, project.id, { title: `Request ${seq}` }),
        ),
      );
      expect(
        results.map((result) =>
          result.status === 'fulfilled'
            ? result.status
            : ((result.reason as { code?: string } | null)?.code ?? result.status),
        ),
      ).toEqual(expected.map(() => 'fulfilled'));
      const issued = results.flatMap((result) =>
        result.status === 'fulfilled' ? [{ seq: result.value.seq, code: result.value.code }] : [],
      );
      expect(issued.sort((left, right) => left.seq - right.seq)).toEqual(expected);
      expect(
        await db.requirement.findMany({
          where: { projectId },
          orderBy: { seq: 'asc' },
          select: { seq: true, code: true },
        }),
      ).toEqual([existing, ...expected]);

      const operation = {
        key: randomUUID(),
        route: `/api/v1/projects/${projectId}/requirements`,
        method: 'POST',
      };
      const intent = { title: 'Retryable requirement', description: 'Product intent' };
      const first = await service.create(principal, projectId, intent, operation);
      const retry = await service.create(principal, projectId, intent, operation);
      expect(retry.id).toBe(first.id);
      await expect(
        service.create(principal, projectId, { ...intent, title: 'Different intent' }, operation),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(await db.requirement.count({ where: { projectId } })).toBe(10);
      expect(
        await db.idempotentOperation.findFirst({ where: { projectId, key: operation.key } }),
      ).toMatchObject({ resultRefs: { requirementId: first.id } });
    } finally {
      try {
        if (projectId) {
          await db.idempotentOperation.deleteMany({ where: { projectId } });
          await db.requirement.deleteMany({ where: { projectId } });
          await db.projectMember.deleteMany({ where: { projectId } });
          await db.project.delete({ where: { id: projectId } });
        }
        if (userId) await db.user.delete({ where: { id: userId } });
      } finally {
        await db.$disconnect();
      }
    }
  });
});
