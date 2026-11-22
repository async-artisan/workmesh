import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  credentialPath,
  loadCredentialFile,
  saveCredential,
  type AgentCredential,
} from './credential-store';
import { makeCredential } from './workspace-fixtures';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe('credential store', () => {
  it.each(['createdAt', 'expiresAt'])('拒绝 %s 非法日期', async (field) => {
    await expect(
      saveCredential('/tmp/workmesh-credential-store-test', {
        ...makeCredential(),
        [field]: 'not-a-date',
      } as never),
    ).rejects.toMatchObject({ code: 'CREDENTIAL_STORE_UNSAFE' });
  });

  it.each(['2026-11-01T00:00:00.000Z', '2026-10-31T23:59:59.999Z'])(
    '拒绝 expiresAt 不晚于 createdAt %s',
    async (expiresAt) => {
      await expect(
        saveCredential('/tmp/workmesh-credential-store-test', {
          ...makeCredential(),
          expiresAt,
        } as never),
      ).rejects.toMatchObject({ code: 'CREDENTIAL_STORE_UNSAFE' });
    },
  );

  it('从文件读取时也拒绝非法日期', async () => {
    const home = await mkdtemp(join(tmpdir(), 'wm-credential-'));
    directories.push(home);
    const credential = makeCredential() as AgentCredential;
    await saveCredential(home, credential);
    const path = credentialPath(home, credential);
    await writeFile(path, `${JSON.stringify({ ...credential, expiresAt: 'not-a-date' })}\n`);

    await expect(loadCredentialFile(path)).rejects.toMatchObject({
      code: 'CREDENTIAL_STORE_UNSAFE',
    });
  });
});
