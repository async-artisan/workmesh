import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ACCEPTANCE_KEY_PATTERN, parseJsonStrict } from '@workmesh/shared';
import { asCliError, CliError } from './errors';
import { ensurePrivateDir, writePrivateFile } from './private-fs';
import {
  renderPrdReview,
  validatePrdReview,
  validatePrdReviewShape,
  type PrdReview,
} from './product-prd';
import { acquireFileLock } from './user-index';

export type ProductMode = 'BRAINSTORM' | 'REQUIREMENT';
export type ProductStatus =
  | 'BRAINSTORMING'
  | 'RECEIVED'
  | 'UNDERSTANDING'
  | 'WAITING_FOR_ANSWER'
  | 'READY_FOR_DRAFT'
  | 'PRD_DRAFT';

export type BrainstormOption = {
  id: string;
  summary: string;
  benefits: string[];
  costs: string[];
  risks: string[];
  assumptions: string[];
  evidenceRefs: Array<{ source: string; note?: string }>;
  status: 'OPEN' | 'SELECTED' | 'REJECTED' | 'DEFERRED';
};

export type BrainstormState = {
  problem: { statement: string; users: string[]; painPoints: string[] };
  ideas: string[];
  options: BrainstormOption[];
  assumptions: string[];
  experiments: Array<{
    id: string;
    hypothesis: string;
    method: string;
    successSignal?: string;
    status: 'PROPOSED' | 'RUNNING' | 'DONE';
  }>;
  decisions: Array<{ text: string; basis?: string; at: string }>;
  selectedOptionId: string | null;
};

export type ProductQuestion = {
  id: string;
  text: string;
  requiresUserDecision: true;
  decisionReason: string;
  options: Array<{ value: string; label: string; description?: string }>;
  dependsOn?: string[];
};

export type ProductUnderstanding = {
  facts: string[];
  goals: string[];
  users: string[];
  scope: { in: string[]; out: string[] };
  businessRules: string[];
  acceptance: Array<{ key: string; text: string; verification?: 'TEST' | 'INSPECTION' | 'DEMO' }>;
  prdReview?: PrdReview | null;
  assumptions: string[];
  unknowns: string[];
  questions: ProductQuestion[];
  currentQuestionId: string | null;
  answerApplications: Array<{
    questionId: string;
    answer: string;
    appliedTo: string[];
    at: string;
  }>;
  evidenceRefs: Array<{ source: string; note?: string }>;
  confirmedAt: string | null;
};

export type ProductRun = {
  protocolVersion: '1.0';
  requestId: string;
  mode: ProductMode;
  requirementId: string | null;
  projectId: string;
  creation?: { kind: 'START' | 'PROMOTE'; operationId: string };
  brainstorm: BrainstormState;
  title: string;
  sourceText: string;
  status: ProductStatus;
  revision: number;
  understanding: ProductUnderstanding;
  prdDraftPath: string | null;
  createdAt: string;
  updatedAt: string;
};

const EMPTY: ProductUnderstanding = {
  facts: [],
  goals: [],
  users: [],
  scope: { in: [], out: [] },
  businessRules: [],
  acceptance: [],
  prdReview: null,
  assumptions: [],
  unknowns: [],
  questions: [],
  currentQuestionId: null,
  answerApplications: [],
  evidenceRefs: [],
  confirmedAt: null,
};

const SYSTEM_UNDERSTANDING_FIELDS = ['currentQuestionId', 'answerApplications', 'confirmedAt'];
const TEXT_FIELDS = [
  'facts',
  'goals',
  'users',
  'businessRules',
  'assumptions',
  'unknowns',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
}

function isTextList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isText);
}

function validateUnderstanding(value: unknown, code: 'VALIDATION_FAILED' | 'PROTOCOL_INVALID') {
  const invalid = (field: string) => {
    throw new CliError(code, `理解稿字段无效：${field}`);
  };
  if (!isRecord(value)) return invalid('understanding');
  validatePrdReviewShape(value.prdReview, code);
  for (const field of TEXT_FIELDS) if (!isTextList(value[field])) invalid(field);
  if (!isRecord(value.scope) || !isTextList(value.scope.in) || !isTextList(value.scope.out))
    invalid('scope');
  if (
    !Array.isArray(value.evidenceRefs) ||
    value.evidenceRefs.some(
      (item) =>
        !isRecord(item) || !isText(item.source) || (item.note !== undefined && !isText(item.note)),
    )
  )
    invalid('evidenceRefs');
  const acceptanceKeys = new Set<string>();
  if (!Array.isArray(value.acceptance)) return invalid('acceptance');
  for (const item of value.acceptance) {
    if (
      !isRecord(item) ||
      !isText(item.key) ||
      !ACCEPTANCE_KEY_PATTERN.test(item.key) ||
      acceptanceKeys.has(item.key) ||
      !isText(item.text) ||
      item.text.length > 2000 ||
      (item.verification !== undefined &&
        item.verification !== 'TEST' &&
        item.verification !== 'INSPECTION' &&
        item.verification !== 'DEMO')
    )
      return invalid('acceptance');
    acceptanceKeys.add(item.key);
  }
  const seen = new Set<string>();
  if (!Array.isArray(value.answerApplications)) return invalid('answerApplications');
  for (const item of value.answerApplications) {
    if (
      !isRecord(item) ||
      !isText(item.questionId) ||
      seen.has(item.questionId) ||
      !isText(item.answer) ||
      !isTextList(item.appliedTo) ||
      !item.appliedTo.length ||
      !isText(item.at)
    )
      return invalid('answerApplications');
    seen.add(item.questionId);
  }
  if (!Array.isArray(value.questions)) return invalid('questions');
  for (const item of value.questions) {
    if (
      !isRecord(item) ||
      !isText(item.id) ||
      seen.has(item.id) ||
      !isText(item.text) ||
      item.requiresUserDecision !== true ||
      !isText(item.decisionReason) ||
      !Array.isArray(item.options) ||
      item.options.some(
        (option) =>
          !isRecord(option) ||
          !isText(option.value) ||
          !isText(option.label) ||
          (option.description !== undefined && !isText(option.description)),
      ) ||
      (item.dependsOn !== undefined &&
        (!isTextList(item.dependsOn) || item.dependsOn.some((id) => !seen.has(id))))
    )
      return invalid('questions');
    seen.add(item.id);
  }
  if (value.currentQuestionId !== (value.questions[0]?.id ?? null)) invalid('currentQuestionId');
  if (value.confirmedAt !== null && !isText(value.confirmedAt)) invalid('confirmedAt');
}

function assertRun(value: unknown): ProductRun {
  if (
    !isRecord(value) ||
    value.protocolVersion !== '1.0' ||
    typeof value.requestId !== 'string' ||
    !isText(value.projectId) ||
    !isText(value.title) ||
    !isText(value.sourceText) ||
    typeof value.revision !== 'number' ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1 ||
    ![
      'BRAINSTORMING',
      'RECEIVED',
      'UNDERSTANDING',
      'WAITING_FOR_ANSWER',
      'READY_FOR_DRAFT',
      'PRD_DRAFT',
    ].includes(String(value.status)) ||
    (value.mode !== 'BRAINSTORM' && value.mode !== 'REQUIREMENT') ||
    (value.requirementId !== null && typeof value.requirementId !== 'string') ||
    (value.prdDraftPath !== null && !isText(value.prdDraftPath)) ||
    !isRecord(value.brainstorm) ||
    !isRecord(value.understanding)
  )
    throw new CliError('PROTOCOL_INVALID', 'Product Agent 状态文件结构非法');
  const creation = value.creation;
  if (
    creation !== undefined &&
    (!isRecord(creation) ||
      value.mode !== 'REQUIREMENT' ||
      (creation.kind !== 'START' && creation.kind !== 'PROMOTE') ||
      !isText(creation.operationId))
  )
    throw new CliError('PROTOCOL_INVALID', '本地需求创建记录无效');
  validateUnderstanding(value.understanding, 'PROTOCOL_INVALID');
  return value as unknown as ProductRun;
}

function stateDir(workspaceDir: string): string {
  return join(workspaceDir, '.workmesh', 'product');
}
function statePath(workspaceDir: string, requestId: string): string {
  if (!/^[a-z0-9][a-z0-9_.-]{0,127}$/i.test(requestId))
    throw new CliError('VALIDATION_FAILED', '本地 request ID 必须是安全的文件名标识');
  return join(stateDir(workspaceDir), `${requestId}.json`);
}

async function withProductLock<T>(workspaceDir: string, requestId: string, run: () => Promise<T>) {
  const path = statePath(workspaceDir, requestId);
  await ensurePrivateDir(dirname(path));
  const lock = await acquireFileLock(`${path}.lock`, {
    waitMs: 250,
    lockLabel: `${basename(path)}.lock`,
  });
  try {
    return await run();
  } finally {
    await lock.release();
  }
}

async function readProductRun(workspaceDir: string, requestId: string): Promise<ProductRun | null> {
  const path = statePath(workspaceDir, requestId);
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new CliError('LOCAL_INPUT_INVALID', '无法读取 Product Agent 状态文件；请核对文件和权限');
  }
  let value: unknown;
  try {
    value = parseJsonStrict(raw);
  } catch {
    throw new CliError('PROTOCOL_INVALID', 'Product Agent 状态文件不是有效 JSON');
  }
  const run = assertRun(value);
  if (run.requestId !== requestId)
    throw new CliError('PROTOCOL_INVALID', 'Product Agent 状态文件的 request ID 不匹配');
  return run;
}

function persistProductRun(workspaceDir: string, run: ProductRun) {
  assertRun(run);
  return writePrivateFile(
    statePath(workspaceDir, run.requestId),
    `${JSON.stringify(run, null, 2)}\n`,
  );
}

export async function saveProductRun(
  workspaceDir: string,
  run: ProductRun,
  expectedRevision: number | null = null,
) {
  return withProductLock(workspaceDir, run.requestId, async () => {
    const current = await readProductRun(workspaceDir, run.requestId);
    if (
      (current?.revision ?? null) !== expectedRevision ||
      (current && current.projectId !== run.projectId)
    )
      throw new CliError('VERSION_CONFLICT', '本地需求已存在或版本已变化；请先执行 product resume');
    if (current && isDeepStrictEqual(current, run)) return;
    if (current && run.revision !== current.revision + 1)
      throw new CliError('VERSION_CONFLICT', '本地需求版本必须顺序递增');
    await persistProductRun(workspaceDir, run);
  });
}

export async function loadProductRun(
  workspaceDir: string,
  requestId: string,
  projectId?: string,
): Promise<ProductRun> {
  const run = await readProductRun(workspaceDir, requestId);
  if (!run) throw new CliError('RESOURCE_NOT_FOUND', `Product Agent 需求不存在：${requestId}`);
  if (projectId && run.projectId !== projectId)
    throw new CliError('RESOURCE_CONFLICT', '本地需求不属于当前工作区项目');
  return run;
}

type RequirementIntent = {
  requestId: string;
  projectId: string;
  operationId?: string;
} & ({ kind: 'START'; title: string; sourceText: string } | { kind: 'PROMOTE' });

export function submitProductRequirement(
  workspaceDir: string,
  intent: RequirementIntent,
  create: (
    run: ProductRun,
    operationId: string,
  ) => Promise<{ requirementId: string; requestId: string }>,
) {
  return withProductLock(workspaceDir, intent.requestId, async () => {
    let run = await readProductRun(workspaceDir, intent.requestId);
    if (run && run.projectId !== intent.projectId)
      throw new CliError('RESOURCE_CONFLICT', '本地需求不属于当前工作区项目');
    if (run?.creation) {
      if (
        run.creation.kind !== intent.kind ||
        (intent.operationId && intent.operationId !== run.creation.operationId) ||
        (intent.kind === 'START' &&
          (intent.title !== run.title || intent.sourceText !== run.sourceText))
      )
        throw new CliError(
          'IDEMPOTENCY_CONFLICT',
          '本地 request 已绑定另一创建意图；请先执行 product resume',
        );
      if (run.requirementId) return { run, requestId: null };
    } else {
      if (intent.kind === 'START') {
        if (run) throw new CliError('VERSION_CONFLICT', '本地需求已存在；请先执行 product resume');
        run = createProductRun({ ...intent, mode: 'REQUIREMENT' });
      } else {
        if (!run) throw new CliError('RESOURCE_NOT_FOUND', '未找到要推进的本地需求');
        run = promoteBrainstorm(run);
      }
      run = {
        ...run,
        creation: { kind: intent.kind, operationId: intent.operationId ?? randomUUID() },
      };
      await persistProductRun(workspaceDir, run);
    }
    const operationId = run.creation!.operationId;
    try {
      const { requirementId, requestId } = await create(run, operationId);
      run = {
        ...run,
        requirementId,
        revision: run.revision + 1,
        updatedAt: new Date().toISOString(),
      };
      await persistProductRun(workspaceDir, run);
      return { run, requestId };
    } catch (error) {
      const failure = asCliError(error);
      throw new CliError(
        failure.code,
        `${failure.message}；使用原 request ${intent.requestId} 和原操作重试，勿新建。`,
        {
          requestId: failure.requestId,
          exitCode: failure.exitCode,
          status: failure.status,
          details: { ...failure.details, productRequestId: intent.requestId, operationId },
        },
      );
    }
  });
}

const EMPTY_BRAINSTORM: BrainstormState = {
  problem: { statement: '', users: [], painPoints: [] },
  ideas: [],
  options: [],
  assumptions: [],
  experiments: [],
  decisions: [],
  selectedOptionId: null,
};

export function createProductRun(input: {
  requestId: string;
  requirementId?: string | null;
  projectId: string;
  title: string;
  sourceText: string;
  mode?: ProductMode;
}): ProductRun {
  statePath('.', input.requestId);
  const now = new Date().toISOString();
  const mode = input.mode ?? 'BRAINSTORM';
  return {
    protocolVersion: '1.0',
    requestId: input.requestId,
    mode,
    requirementId: input.requirementId ?? null,
    projectId: input.projectId,
    title: input.title,
    sourceText: input.sourceText,
    brainstorm: structuredClone(EMPTY_BRAINSTORM),
    status: mode === 'BRAINSTORM' ? 'BRAINSTORMING' : 'RECEIVED',
    revision: 1,
    understanding: structuredClone(EMPTY),
    prdDraftPath: null,
    createdAt: now,
    updatedAt: now,
  };
}

export function updateBrainstorm(run: ProductRun, patch: Partial<BrainstormState>): ProductRun {
  if (run.mode !== 'BRAINSTORM') throw new CliError('VALIDATION_FAILED', '当前不是头脑风暴模式');
  return {
    ...run,
    brainstorm: {
      ...run.brainstorm,
      ...patch,
      problem: patch.problem
        ? { ...run.brainstorm.problem, ...patch.problem }
        : run.brainstorm.problem,
    },
    revision: run.revision + 1,
    updatedAt: new Date().toISOString(),
  };
}

export function selectBrainstormOption(run: ProductRun, optionId: string): ProductRun {
  if (run.mode !== 'BRAINSTORM') throw new CliError('VALIDATION_FAILED', '当前不是头脑风暴模式');
  const option = run.brainstorm.options.find((item) => item.id === optionId);
  if (!option) throw new CliError('RESOURCE_NOT_FOUND', `方案不存在：${optionId}`);
  const options = run.brainstorm.options.map((item) => ({
    ...item,
    status:
      item.id === optionId
        ? ('SELECTED' as const)
        : item.status === 'SELECTED'
          ? ('OPEN' as const)
          : item.status,
  }));
  return {
    ...run,
    brainstorm: { ...run.brainstorm, options, selectedOptionId: optionId },
    revision: run.revision + 1,
    updatedAt: new Date().toISOString(),
  };
}

export function promoteBrainstorm(run: ProductRun): ProductRun {
  if (run.mode !== 'BRAINSTORM') throw new CliError('VALIDATION_FAILED', '当前已经是需求模式');
  const selected = run.brainstorm.selectedOptionId;
  if (!selected) throw new CliError('VALIDATION_FAILED', '请先选择一个要推进的方案');
  const option = run.brainstorm.options.find((item) => item.id === selected);
  if (!option) throw new CliError('PROTOCOL_INVALID', '已选择的方案不存在');
  const facts = [run.brainstorm.problem.statement, ...run.brainstorm.problem.painPoints].filter(
    Boolean,
  );
  const goals = [option.summary];
  const now = new Date().toISOString();
  return {
    ...run,
    mode: 'REQUIREMENT',
    status: 'UNDERSTANDING',
    brainstorm: {
      ...run.brainstorm,
      decisions: [
        ...run.brainstorm.decisions,
        { text: `推进方案：${option.summary}`, basis: option.assumptions.join('；'), at: now },
      ],
    },
    understanding: {
      ...run.understanding,
      facts,
      goals,
      users: run.brainstorm.problem.users,
      assumptions: [...run.brainstorm.assumptions, ...option.assumptions],
      evidenceRefs: option.evidenceRefs,
    },
    revision: run.revision + 1,
    updatedAt: now,
  };
}

function assertRequirementMode(run: ProductRun) {
  if (run.mode !== 'REQUIREMENT')
    throw new CliError('VALIDATION_FAILED', '请先选择方案并提升为正式需求');
  if (run.creation && !run.requirementId)
    throw new CliError('VERSION_CONFLICT', '正式需求创建结果待核对；请使用原 request 重试创建');
}

export function updateUnderstanding(run: ProductRun, patch: unknown): ProductRun {
  assertRequirementMode(run);
  if (!isRecord(patch) || Object.keys(patch).some((field) => !Object.hasOwn(EMPTY, field)))
    throw new CliError('VALIDATION_FAILED', '--understanding 必须是包含已知字段的 JSON 对象');
  if (SYSTEM_UNDERSTANDING_FIELDS.some((field) => Object.hasOwn(patch, field)))
    throw new CliError('VALIDATION_FAILED', '当前问题、答复历史和确认时间由协议维护');
  const scope = patch.scope;
  if (scope !== undefined && !isRecord(scope))
    throw new CliError('VALIDATION_FAILED', '理解稿字段无效：scope');
  const understanding: ProductUnderstanding = {
    ...run.understanding,
    ...(patch as Partial<ProductUnderstanding>),
    scope: { ...run.understanding.scope, ...scope },
  };
  understanding.currentQuestionId = understanding.questions?.[0]?.id ?? null;
  validateUnderstanding(understanding, 'VALIDATION_FAILED');
  if (
    run.understanding.questions.some(
      (item, i) => !isDeepStrictEqual(item, understanding.questions[i]),
    )
  )
    throw new CliError('VALIDATION_FAILED', '不能删除、改写或重排待答问题；请先回答当前问题');
  if (isDeepStrictEqual(understanding, run.understanding)) return run;
  return {
    ...run,
    understanding: { ...understanding, confirmedAt: null },
    status: understanding.currentQuestionId ? 'WAITING_FOR_ANSWER' : 'UNDERSTANDING',
    prdDraftPath: null,
    revision: run.revision + 1,
    updatedAt: new Date().toISOString(),
  };
}

export function answerQuestion(
  run: ProductRun,
  questionId: string,
  answer: string,
  appliedTo: string[],
): ProductRun {
  assertRequirementMode(run);
  if (!isText(answer) || !isTextList(appliedTo) || !appliedTo.length)
    throw new CliError('VALIDATION_FAILED', '答复必须属于正式需求，并包含用户原话和落点');
  const previous = run.understanding.answerApplications.find(
    (item) => item.questionId === questionId,
  );
  if (previous) {
    if (previous.answer === answer && isDeepStrictEqual(previous.appliedTo, appliedTo)) return run;
    throw new CliError('VERSION_CONFLICT', '该问题已有答复；不能改写历史，请登记新的问题');
  }
  if (run.understanding.currentQuestionId !== questionId)
    throw new CliError(
      'VERSION_CONFLICT',
      `只能回答当前问题：${run.understanding.currentQuestionId ?? '(无)'}`,
    );
  const now = new Date().toISOString();
  const remaining = run.understanding.questions.slice(1);
  const next = {
    ...run,
    understanding: {
      ...run.understanding,
      questions: remaining,
      currentQuestionId: remaining[0]?.id ?? null,
      confirmedAt: null,
      answerApplications: [
        ...run.understanding.answerApplications,
        { questionId, answer, appliedTo, at: now },
      ],
    },
    prdDraftPath: null,
    revision: run.revision + 1,
    updatedAt: now,
  };
  next.status = remaining.length ? 'WAITING_FOR_ANSWER' : 'UNDERSTANDING';
  return next;
}

export function confirmUnderstanding(run: ProductRun): ProductRun {
  assertRequirementMode(run);
  if (run.understanding.questions.length || run.understanding.unknowns.length)
    throw new CliError('VALIDATION_FAILED', '仍有未解决问题或未知项，不能确认理解');
  if (run.understanding.prdReview)
    validatePrdReview(run.understanding.prdReview, run.understanding.acceptance);
  if (
    run.understanding.confirmedAt &&
    (run.status === 'READY_FOR_DRAFT' || run.status === 'PRD_DRAFT')
  )
    return run;
  const now = new Date().toISOString();
  return {
    ...run,
    status: 'READY_FOR_DRAFT',
    revision: run.revision + 1,
    prdDraftPath: null,
    understanding: { ...run.understanding, confirmedAt: now },
    updatedAt: now,
  };
}

export function renderPrd(run: ProductRun): string {
  const u = run.understanding;
  if (
    run.mode !== 'REQUIREMENT' ||
    !u.confirmedAt ||
    u.questions.length ||
    u.unknowns.length ||
    (run.status !== 'READY_FOR_DRAFT' && run.status !== 'PRD_DRAFT')
  )
    throw new CliError('VALIDATION_FAILED', '只有确认理解后才能生成 PRD 草稿');
  if (u.prdReview) validatePrdReview(u.prdReview, u.acceptance);
  const revision = run.status === 'PRD_DRAFT' ? run.revision - 1 : run.revision;
  const bullets = (items: string[]) =>
    items.length ? items.map((item) => `- ${item}`).join('\n') : '- （未提供）';
  const acceptance = u.acceptance.length
    ? u.acceptance
        .map(
          (item) =>
            `- ${item.key}: ${u.prdReview ? item.text.trim() : item.text}${item.verification ? `（${item.verification}）` : ''}`,
        )
        .join('\n')
    : '- （待补充）';
  return `# ${run.title}\n\n> Product Agent PRD ${u.prdReview ? '待评审稿（未发布）' : 'draft'} · request ${run.requestId} · understanding revision ${revision}\n\n## 背景与事实\n${bullets(u.facts)}\n\n## 目标\n${bullets(u.goals)}\n\n## 用户\n${bullets(u.users)}\n\n## 范围\n### 做什么\n${bullets(u.scope.in)}\n### 不做什么\n${bullets(u.scope.out)}\n\n## 业务规则\n${bullets(u.businessRules)}\n\n## 假设与依据\n### 假设\n${bullets(u.assumptions)}\n### 依据\n${u.evidenceRefs.length ? u.evidenceRefs.map((item) => `- ${item.source}${item.note ? `：${item.note}` : ''}`).join('\n') : '- （未提供）'}\n\n${u.prdReview ? renderPrdReview(u.prdReview) : ''}## 验收标准\n${acceptance}\n`;
}

async function writeDraftFile(file: string, content: string) {
  const inspect = async () => {
    try {
      if ((await lstat(file)).isFile() && (await readFile(file, 'utf8')) === content) return true;
      throw new CliError('LOCAL_MANAGED_FILE_MODIFIED', '草稿路径已有不同内容，原文件未覆盖');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  };
  if (await inspect()) return;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(dirname(file), '.workmesh-draft-'));
  const temporary = join(directory, 'draft.md');
  try {
    await writeFile(temporary, content, { flag: 'wx', mode: 0o600 });
    // An exclusive link publishes the complete draft without replacing an existing file.
    await link(temporary, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !(await inspect())) throw error;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function writePrdDraft(
  workspaceDir: string,
  run: ProductRun,
  fileName?: string,
): Promise<ProductRun> {
  return withProductLock(workspaceDir, run.requestId, async () => {
    const current = await loadProductRun(workspaceDir, run.requestId, run.projectId);
    if (current.revision !== run.revision)
      throw new CliError('VERSION_CONFLICT', '本地需求版本已变化；请先执行 product resume');
    const content = renderPrd(current);
    const savedPath = current.status === 'PRD_DRAFT' ? current.prdDraftPath : null;
    const file = resolve(
      fileName ??
        savedPath ??
        join(stateDir(workspaceDir), `${run.requestId}-r${run.revision}-prd-draft.md`),
    );
    if (savedPath && resolve(savedPath) !== file)
      throw new CliError('VERSION_CONFLICT', '当前理解已生成草稿；请使用已记录的路径');
    await writeDraftFile(file, content);
    if (savedPath) return current;
    const next = {
      ...current,
      status: 'PRD_DRAFT' as const,
      prdDraftPath: file,
      revision: current.revision + 1,
      updatedAt: new Date().toISOString(),
    };
    await persistProductRun(workspaceDir, next);
    return next;
  });
}
