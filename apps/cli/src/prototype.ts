import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  canonicalJson,
  MAX_PROTOTYPE_BYTES,
  matchesPrototypeBasis,
  PROTOTYPE_MEDIA_TYPE,
  prototypeBasisOf,
  sha256Bytes,
  verifyPrototypeBundle,
} from '@workmesh/shared';
import type { SnapshotView } from './context';
import { CliError } from './errors';

async function snapshotBasis(snapshot: SnapshotView) {
  if (
    (await sha256Bytes(Buffer.from(canonicalJson(snapshot.manifest)))) !== snapshot.manifestDigest
  )
    throw new CliError('CONTENT_INTEGRITY_FAILED', '快照清单摘要不匹配');
  const basis = prototypeBasisOf(snapshot.id, snapshot.manifest);
  if (!basis) throw new CliError('BASELINE_STALE', '快照没有可核对的已发布 PRD 基线');
  return basis;
}

export async function buildPrototype(snapshot: SnapshotView, htmlPath: string, bundlePath: string) {
  const basis = await snapshotBasis(snapshot);
  const bytes = await readFile(resolve(htmlPath));
  if (bytes.length > MAX_PROTOTYPE_BYTES)
    throw new CliError('LOCAL_INPUT_INVALID', '原型 HTML 大小不得超过 2 MiB');
  const bundle = Buffer.from(
    `${JSON.stringify({
      schemaVersion: '1.0',
      ...basis,
      prototypeSha256: await sha256Bytes(bytes),
      htmlBase64: bytes.toString('base64'),
    })}\n`,
  );
  const evidence = await verifyPrototypeBundle(bundle);
  if (!evidence)
    throw new CliError('LOCAL_INPUT_INVALID', '需要含 HTML doctype 和根元素的 UTF-8 完整页面');
  const file = resolve(bundlePath);
  try {
    await writeFile(file, bundle, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (!(await readFile(file)).equals(bundle))
      throw new CliError('LOCAL_MANAGED_FILE_MODIFIED', '输出路径已有不同内容，原文件未覆盖');
  }
  const { bytes: _, ...binding } = evidence;
  return {
    ...binding,
    manifest: {
      workflowDefinitionRevisionId: snapshot.manifest.workflowDefinitionRevisionId,
      localRunId: `prototype-${evidence.prototypeSha256}`,
      items: [
        {
          kind: 'DESIGN',
          schemaVersion: '1.0',
          storage: 'HOSTED',
          mediaType: PROTOTYPE_MEDIA_TYPE,
          file,
          byteLength: bundle.length,
          sha256: await sha256Bytes(bundle),
        },
      ],
    },
  };
}

export async function verifyPrototype(snapshot: SnapshotView, bundlePath: string) {
  const basis = await snapshotBasis(snapshot);
  const evidence = await verifyPrototypeBundle(await readFile(resolve(bundlePath)));
  if (!evidence) throw new CliError('CONTENT_INTEGRITY_FAILED', '原型包结构或 HTML 摘要无效');
  if (!matchesPrototypeBasis(evidence, basis))
    throw new CliError('BASELINE_STALE', '原型包不属于指定快照及 PRD');
  const { bytes: _, ...binding } = evidence;
  return binding;
}
