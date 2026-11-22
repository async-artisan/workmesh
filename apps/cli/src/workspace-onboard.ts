import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { canonicalJson } from '@workmesh/shared';
import { buildCandidate, requireCandidateResultRefs, type CandidatePayload } from './candidate';
import { assertUuid } from './config';
import { asCliError, CliError } from './errors';
import { git } from './git';
import { assertReusable, readReceipt, requestDigestOf } from './receipts';
import { bindPlatform } from './workspace-bind';
import { legacyWorkspaceView, resolveActiveWorkspace } from './workspace-config';

const ENTRY_FILES = [
  'README.md',
  'AGENTS.md',
  'ARCHITECTURE.md',
  'CONTRIBUTING.md',
  'docs/README.md',
  'handbook/README.md',
  'handbook/start-here.md',
];
const MAX_FILES = 20;
const MAX_BYTES = 256 * 1024;
const PRIVATE_COMPONENT =
  /^(?:env(?:[._-]|$)|tempconfig(?:[._-]|$)|(?:credentials?|secrets?|tokens?|passwords?|private[-_]?keys?|node_modules|vendor|dist|build|coverage|logs?|backups?)(?:[._-]|$))/i;
const SECRET_TEXT =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:wm_a1\.[\w-]+\.[\w-]{43}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[\w]{30,})\b|\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]+:[^\s/@]+@/i;
const gitFlags = ['--no-lazy-fetch', '--no-optional-locks', '--no-replace-objects'];

function hash(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function checkedPath(input: string): string {
  const path = input.replaceAll('\\', '/');
  if (
    path.length > 200 ||
    !/\.(?:md|markdown|txt)$/i.test(path) ||
    /[<>:"|?*`]/.test(path) ||
    [...path].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ||
    path
      .split('/')
      .some(
        (part) =>
          !part ||
          part.startsWith('.') ||
          part.endsWith('.') ||
          part.trim() !== part ||
          PRIVATE_COMPONENT.test(part),
      )
  )
    throw new CliError('LOCAL_INPUT_INVALID', '仅接受工作区内非敏感的 Markdown、TXT 相对路径。');
  return path;
}

async function inspectPath(root: string, path: string) {
  let absolute = root;
  const parts = path.split('/');
  for (const [index, part] of parts.entries()) {
    absolute = join(absolute, part);
    const stat = await lstat(absolute);
    if (index === parts.length - 1 ? stat.isFile() && stat.nlink === 1 : stat.isDirectory()) {
      if (index === parts.length - 1) return { absolute, stat };
    } else throw new Error('unsafe source path');
  }
  throw new Error('empty source path');
}

async function readSource(root: string, path: string) {
  let source: Awaited<ReturnType<typeof inspectPath>>;
  let bytes: Buffer;
  try {
    source = await inspectPath(root, path);
    if (source.stat.size < 1 || source.stat.size > MAX_BYTES)
      throw new Error('invalid source size');
    const file = await open(
      source.absolute,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const current = await file.stat();
      if (
        !current.isFile() ||
        current.nlink !== 1 ||
        current.dev !== source.stat.dev ||
        current.ino !== source.stat.ino ||
        current.size !== source.stat.size ||
        relative(source.absolute, await realpath(source.absolute)) !== ''
      )
        throw new Error('source changed during open');
      bytes = Buffer.alloc(current.size);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      const after = await file.stat();
      if (
        bytesRead !== current.size ||
        after.size !== current.size ||
        after.mtimeMs !== current.mtimeMs ||
        after.ctimeMs !== current.ctimeMs
      )
        throw new Error('source changed during read');
    } finally {
      await file.close();
    }
  } catch {
    throw new CliError(
      'LOCAL_INPUT_INVALID',
      `无法读取 ${path}，请选择工作区内 1–256 KiB 以内且不经过链接的普通文本文件。`,
    );
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new CliError('LOCAL_INPUT_INVALID', `${path} 必须是 UTF-8 文本。`);
  }
  if (!text.trim() || text.includes('\0') || SECRET_TEXT.test(text))
    throw new CliError(
      'LOCAL_INPUT_INVALID',
      `${path} 含空正文、二进制内容或疑似凭据，请检查并脱敏。`,
    );
  return { ...source, bytes };
}

/** 只比较本机文件与 Git 树中的 blob，不执行仓库过滤器，也不读取其他文件正文。 */
async function committedSource(absolute: string, bytes: Buffer) {
  const rootResult = await git([
    ...gitFlags,
    '-C',
    dirname(absolute),
    'rev-parse',
    '--show-toplevel',
  ]);
  if (rootResult.code !== 0) return null;
  const root = rootResult.stdout.trimEnd();
  if (!isAbsolute(root)) return null;
  const repoPath = relative(root, absolute).split(sep).join('/');
  if (repoPath.startsWith('../') || isAbsolute(repoPath)) return null;
  const head = await git([...gitFlags, '-C', root, 'rev-parse', '--verify', 'HEAD^{commit}']);
  const commitSha = head.stdout.trim();
  if (head.code !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commitSha)) return null;
  const file = await git([
    ...gitFlags,
    '-C',
    root,
    'ls-tree',
    '-z',
    '--full-tree',
    commitSha,
    '--',
    `:(literal)${repoPath}`,
  ]);
  const blob = /^100[67][0-7]{2} blob ([a-f0-9]+)\t/.exec(file.stdout)?.[1];
  const expected = createHash(commitSha.length === 40 ? 'sha1' : 'sha256')
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest('hex');
  if (file.code !== 0 || blob !== expected) return null;
  return { root, repoPath, commitSha };
}

export type OnboardTarget = {
  projectId: string;
  platform: { origin: string; apiBasePath: string };
  roleKey: string;
  knowledgeBaseId: string;
};

/** 首次初始化以目标及来源路径为操作身份，避免文件换版后重跑变成重复创建。 */
export function onboardOperationId(target: OnboardTarget, path: string): string {
  const { projectId, platform, knowledgeBaseId } = target;
  const digest = hash(
    canonicalJson(['workspace-onboard-v1', projectId, platform, knowledgeBaseId, path]),
  );
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

export async function prepareWorkspaceOnboard(input: {
  dir: string;
  files: string[];
  knowledgeBaseId?: string;
  api?: string;
}) {
  if (input.files.length > MAX_FILES)
    throw new CliError('VALIDATION_FAILED', `单批最多选择 ${MAX_FILES} 个文档。`);
  const knowledgeBaseId =
    input.knowledgeBaseId && assertUuid(input.knowledgeBaseId, '--kb').toLowerCase();
  const paths = input.files.map(checkedPath).sort();
  if (new Set(paths).size !== paths.length)
    throw new CliError('VALIDATION_FAILED', '同一个文档只能选择一次。');
  const root = await realpath(input.dir).catch(() => {
    throw new CliError('LOCAL_INPUT_INVALID', '无法读取 --dir 指定的工作区。');
  });
  const active = await resolveActiveWorkspace(root).catch((error: unknown) => {
    if (error instanceof CliError && error.code === 'CONFIG_NOT_FOUND') return null;
    throw error;
  });
  const workspace = active?.kind === 'V2' ? legacyWorkspaceView(active.config) : active?.config;
  const platform = workspace ? bindPlatform(workspace.platform, input.api) : null;
  const target =
    workspace?.roleKey && platform && knowledgeBaseId
      ? {
          projectId: workspace.projectId,
          platform,
          roleKey: workspace.roleKey,
          knowledgeBaseId,
        }
      : null;
  const bindings = active?.kind === 'V2' ? active.config.repositories : [];
  const suggestions: string[] = [];
  if (paths.length === 0) {
    // shortcut: 只盘点固定入口，深层资料由用户明确选择，目录级盘点另行验收。
    for (const prefix of new Set(['.', ...bindings.slice(0, MAX_FILES).map((repo) => repo.path)])) {
      for (const name of ENTRY_FILES) {
        const path = prefix === '.' ? name : `${prefix}/${name}`;
        try {
          await inspectPath(root, checkedPath(path));
          suggestions.push(path);
        } catch {
          // 缺失或不安全的入口不会出现在建议中。
        }
      }
    }
  }
  const sources = [];
  const identities = new Set<string>();
  for (const path of paths) {
    const { absolute, bytes, stat } = await readSource(root, path);
    const identity = `${stat.dev}:${stat.ino}`;
    if (identities.has(identity))
      throw new CliError('VALIDATION_FAILED', '同一个文档只能选择一次。');
    identities.add(identity);
    const source = await committedSource(absolute, bytes);
    const repoRoot = source && (relative(root, source.root).split(sep).join('/') || '.');
    const matches = bindings.filter(
      (binding) => !binding.needsRevalidation && binding.path === repoRoot,
    );
    const proof = {
      path,
      source: source ? 'GIT_COMMIT' : 'LOCAL_UNVERIFIED',
      repositoryId: matches.length === 1 ? matches[0]!.projectRepositoryId : null,
      repoPath: source?.repoPath ?? null,
      commitSha: source?.commitSha ?? null,
      sha256: hash(bytes),
      byteLength: bytes.length,
    };
    const locator = source
      ? `Git \`${source.repoPath}\` @ \`${source.commitSha}\``
      : '本机资料，未核验到 Git 提交';
    const repo = proof.repositoryId ? `（本机仓库绑定 \`${proof.repositoryId}\`）` : '';
    const body = Buffer.concat([
      bytes,
      Buffer.from(
        `\n\n---\n\n来源：\`${path}\`，${locator}${repo}。原文 SHA-256 \`${proof.sha256}\`。\n`,
      ),
    ]);
    sources.push({ absolute, body, proof: { ...proof, candidateSha256: hash(body) } });
  }
  const files = sources.map(({ proof }) => proof);
  return {
    root,
    sources,
    plan: {
      target,
      suggestions,
      files,
      digest: target && files.length ? hash(canonicalJson({ version: 1, target, files })) : null,
    },
  };
}

export async function submitWorkspaceOnboard(input: {
  target: OnboardTarget;
  sources: Awaited<ReturnType<typeof prepareWorkspaceOnboard>>['sources'];
  workspaceDir: string;
  scopeKey: string;
  credentialId: string;
  write: (
    candidate: CandidatePayload,
    operationId: string,
  ) => Promise<{
    data: unknown;
    requestId: string;
  }>;
}) {
  const { target, sources, workspaceDir, scopeKey, credentialId } = input;
  const items = [];
  for (const { absolute, body, proof } of sources) {
    const operationId = onboardOperationId(target, proof.path);
    const candidate = await buildCandidate(
      target.projectId,
      {
        kind: 'KNOWLEDGE',
        knowledgeBaseId: target.knowledgeBaseId,
        file: absolute,
        title: proof.path,
      },
      {
        bytes: body,
        sourceFiles: [{ path: proof.path, sha256: proof.sha256, byteLength: proof.byteLength }],
      },
    );
    const receipt = await readReceipt(workspaceDir, operationId).catch((error: unknown) => {
      if (error instanceof CliError && error.code === 'RESOURCE_NOT_FOUND') return null;
      throw error;
    });
    if (receipt) {
      assertReusable(receipt, {
        scopeKey,
        credentialId,
        requestDigest: await requestDigestOf('POST', candidate.relativeRoute, candidate.body),
      });
    }
    const existing =
      receipt?.status === 'COMMITTED' ? requireCandidateResultRefs(receipt.resultRefs) : null;
    items.push({ path: proof.path, operationId, candidate, existing });
  }

  const completed = [];
  for (const item of items) {
    const { path, operationId, candidate, existing } = item;
    try {
      const written = existing ? null : await input.write(candidate, operationId);
      const refs = existing ?? requireCandidateResultRefs(written?.data);
      completed.push({
        path,
        operationId,
        ...refs,
        reused: existing !== null,
        requestId: written?.requestId ?? null,
      });
    } catch (error) {
      const failure = asCliError(error);
      throw new CliError(
        failure.code,
        `已完成 ${completed.length}/${items.length} 项，${path} 提交停止：${failure.message}`,
        {
          status: failure.status,
          requestId: failure.requestId,
          exitCode: failure.exitCode,
          details: { ...failure.details, operationId, path, completed },
        },
      );
    }
  }
  return completed;
}
