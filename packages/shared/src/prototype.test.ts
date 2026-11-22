import { describe, expect, it } from 'vitest';
import { sha256Bytes } from './bytes';
import { prototypeBasisOf, verifyPrototypeBundle } from './prototype';

const snapshotId = '00000000-0000-4000-8000-000000000001';
const prdRevisionId = '00000000-0000-4000-8000-000000000002';
const prdSha256 = 'a'.repeat(64);
const basis = { snapshotId, prdRevisionId, prdSha256 };
const bytes = new TextEncoder().encode('<!doctype html><html lang="zh"><title>原型</title>');

describe('prototype evidence', () => {
  it('requires the same published PRD in the manifest baseline and resource', () => {
    const reference = {
      refId: 'prd',
      kind: 'DOCUMENT_REVISION',
      authority: 'PUBLISHED',
      targetId: prdRevisionId,
      sha256: prdSha256,
    };
    const manifest = {
      baselinePolicy: 'PUBLISHED_PRD',
      productBaseline: basis,
      resources: [reference],
    };
    expect(prototypeBasisOf(snapshotId, manifest)).toEqual(basis);
    expect(
      prototypeBasisOf(snapshotId, {
        ...manifest,
        resources: [{ ...reference, authority: 'CANDIDATE' }],
      }),
    ).toBeNull();
    expect(
      prototypeBasisOf(snapshotId, {
        ...manifest,
        resources: [{ ...reference, sha256: 'b'.repeat(64) }],
      }),
    ).toBeNull();
  });

  it('verifies exact HTML bytes and rejects changed content or agent-provided conclusions', async () => {
    const item = {
      schemaVersion: '1.0',
      ...basis,
      prototypeSha256: await sha256Bytes(bytes),
      htmlBase64: Buffer.from(bytes).toString('base64'),
    };
    expect(await verifyPrototypeBundle(JSON.stringify(item))).toMatchObject({
      ...basis,
      prototypeSha256: item.prototypeSha256,
      bytes,
    });
    expect(
      await verifyPrototypeBundle(JSON.stringify({ ...item, prototypeSha256: 'b'.repeat(64) })),
    ).toBeNull();
    expect(await verifyPrototypeBundle(JSON.stringify({ ...item, verified: true }))).toBeNull();
    const other = new TextEncoder().encode('not an HTML document');
    expect(
      await verifyPrototypeBundle(
        JSON.stringify({
          ...item,
          prototypeSha256: await sha256Bytes(other),
          htmlBase64: Buffer.from(other).toString('base64'),
        }),
      ),
    ).toBeNull();
  });
});
