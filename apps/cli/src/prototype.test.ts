import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalJson, PROTOTYPE_MEDIA_TYPE, sha256Bytes } from '@workmesh/shared';
import { describe, expect, it } from 'vitest';
import type { SnapshotView } from './context';
import { buildDeliver } from './deliver';
import { buildPrototype, verifyPrototype } from './prototype';

async function snapshot(): Promise<SnapshotView> {
  const projectId = '00000000-0000-4000-8000-000000000001';
  const taskId = '00000000-0000-4000-8000-000000000002';
  const id = '00000000-0000-4000-8000-000000000003';
  const prdRevisionId = '00000000-0000-4000-8000-000000000004';
  const prdSha256 = 'a'.repeat(64);
  const resources = [
    {
      refId: 'prd',
      kind: 'DOCUMENT_REVISION',
      authority: 'PUBLISHED',
      targetId: prdRevisionId,
      sha256: prdSha256,
      byteLength: 20,
      mediaType: 'text/markdown',
    },
  ] as const;
  const manifest = {
    schemaVersion: '1.0' as const,
    projectId,
    taskId,
    taskGeneration: 1,
    requirementId: '00000000-0000-4000-8000-000000000005',
    workflowDefinitionRevisionId: '00000000-0000-4000-8000-000000000006',
    baselinePolicy: 'PUBLISHED_PRD',
    productBaseline: { prdRevisionId, prdSha256 },
    resources: [...resources],
  };
  return {
    id,
    projectId,
    taskId,
    manifest,
    resources: manifest.resources,
    manifestDigest: await sha256Bytes(Buffer.from(canonicalJson(manifest))),
  };
}

describe('prototype build and verify', () => {
  it('builds a replay-safe DESIGN delivery without executing HTML and rejects changed bytes or snapshot', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wm-prototype-'));
    const html = join(dir, 'prototype.html');
    const bundle = join(dir, 'prototype.json');
    const manifest = join(dir, 'manifest.json');
    const source = '<!doctype html><html lang="zh"><title>原型</title><body>示例</body></html>';
    await writeFile(html, source);
    const context = await snapshot();
    const built = await buildPrototype(context, html, bundle);
    expect(await buildPrototype(context, html, bundle)).toEqual(built);
    expect(await verifyPrototype(context, bundle)).toMatchObject({
      snapshotId: context.id,
      prototypeSha256: built.prototypeSha256,
    });
    await expect(
      verifyPrototype({ ...context, id: '00000000-0000-4000-8000-000000000007' }, bundle),
    ).rejects.toMatchObject({ code: 'BASELINE_STALE' });
    await writeFile(manifest, JSON.stringify(built.manifest));
    expect((await buildDeliver(manifest)).payload.items[0]).toMatchObject({
      kind: 'DESIGN',
      mediaType: PROTOTYPE_MEDIA_TYPE,
    });
    await writeFile(html, source.replace('示例', '二次编辑'));
    await expect(buildPrototype(context, html, bundle)).rejects.toMatchObject({
      code: 'LOCAL_MANAGED_FILE_MODIFIED',
    });
    const original = JSON.parse(await readFile(bundle, 'utf8'));
    await writeFile(
      bundle,
      JSON.stringify({
        ...original,
        htmlBase64: Buffer.from(source.replace('示例', '篡改')).toString('base64'),
      }),
    );
    await expect(verifyPrototype(context, bundle)).rejects.toMatchObject({
      code: 'CONTENT_INTEGRITY_FAILED',
    });
    await expect(buildDeliver(manifest)).rejects.toMatchObject({
      code: 'CONTENT_INTEGRITY_FAILED',
    });
  });
});
