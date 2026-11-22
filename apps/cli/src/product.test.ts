import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildCandidate } from './candidate';
import {
  answerQuestion,
  confirmUnderstanding,
  createProductRun,
  loadProductRun,
  saveProductRun,
  updateUnderstanding,
  writePrdDraft,
  promoteBrainstorm,
  selectBrainstormOption,
  submitProductRequirement,
  updateBrainstorm,
} from './product';

const base = () =>
  createProductRun({
    requestId: 'REQ-001',
    requirementId: '00000000-0000-4000-8000-000000000001',
    projectId: '00000000-0000-4000-8000-000000000002',
    title: '批量导入',
    sourceText: '需要批量导入客户',
    mode: 'REQUIREMENT',
  });

const question = (id: string) => ({
  id,
  text: '导入范围？',
  requiresUserDecision: true as const,
  decisionReason: '影响验收',
  options: [],
});

const reviewInput = {
  acceptance: [
    { key: 'import-rows', text: '上传 CSV 后显示已导入行数', verification: 'DEMO' },
    { key: 'reject-limit', text: '超过 1,000 行时拒绝整批，不写入数据', verification: 'TEST' },
    { key: 'result-summary', text: '用户可以查看本次导入结果', verification: 'INSPECTION' },
    { key: 'import-latency', text: '1,000 行的导入在 5 秒内返回结果', verification: 'TEST' },
  ],
  prdReview: {
    scenarios: [
      {
        priority: 'P2',
        title: '查看结果',
        flow: '导入后打开结果摘要',
        acceptanceKeys: ['result-summary'],
      },
      {
        priority: 'P1',
        title: '批量导入',
        flow: '选择有效 CSV 并提交',
        acceptanceKeys: ['import-rows'],
      },
    ],
    risks: [
      { kind: 'BOUNDARY', text: 'CSV 最多 1,000 行', acceptanceKeys: ['reject-limit'] },
      { kind: 'EXCEPTION', text: '超过上限时不接受部分行', acceptanceKeys: ['reject-limit'] },
      { kind: 'NON_FUNCTIONAL', text: '最大批次耗时受限', acceptanceKeys: ['import-latency'] },
    ],
  },
};

describe('Product Agent protocol', () => {
  it('keeps brainstorming local until a selected option is promoted', () => {
    const run = createProductRun({
      requestId: 'B-001',
      projectId: '00000000-0000-4000-8000-000000000002',
      title: '客户导入',
      sourceText: '探索客户导入',
      mode: 'BRAINSTORM',
    });
    const explored = updateBrainstorm(run, {
      problem: { statement: '录入成本高', users: ['销售'], painPoints: ['重复录入'] },
      options: [
        {
          id: 'csv',
          summary: 'CSV 导入',
          benefits: ['快'],
          costs: [],
          risks: [],
          assumptions: ['用户有 CSV'],
          evidenceRefs: [],
          status: 'OPEN',
        },
      ],
      assumptions: ['需要验证字段格式'],
    });
    expect(explored.requirementId).toBeNull();
    const selected = selectBrainstormOption(explored, 'csv');
    const promoted = promoteBrainstorm(selected);
    expect(promoted.mode).toBe('REQUIREMENT');
    expect(promoted.requirementId).toBeNull();
    expect(promoted.understanding.goals).toEqual(['CSV 导入']);
    expect(promoted.brainstorm.selectedOptionId).toBe('csv');
  });
  it('persists a structured understanding and exposes only the first question', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wm-product-'));
    const run = updateUnderstanding(base(), {
      facts: ['客户需要批量导入'],
      questions: [
        {
          id: 'q-fields',
          text: '支持哪些字段？',
          requiresUserDecision: true,
          decisionReason: '影响校验',
          options: [{ value: 'core', label: '核心字段' }],
        },
        {
          id: 'q-dedupe',
          text: '是否去重？',
          requiresUserDecision: true,
          decisionReason: '影响规则',
          options: [{ value: 'yes', label: '是' }],
        },
      ],
    });
    await saveProductRun(dir, run);
    const restored = await loadProductRun(dir, 'REQ-001');
    expect(restored.status).toBe('WAITING_FOR_ANSWER');
    expect(restored.understanding.currentQuestionId).toBe('q-fields');
    expect(restored.understanding.questions).toHaveLength(2);
  });

  it('requires the current question and records answer application atomically', () => {
    const run = updateUnderstanding(base(), {
      questions: [
        {
          id: 'q1',
          text: '范围？',
          requiresUserDecision: true,
          decisionReason: '影响验收',
          options: [{ value: 'core', label: '核心' }],
        },
      ],
    });
    const next = answerQuestion(run, 'q1', '核心范围', ['scope.in[0]', 'acceptance[0]']);
    expect(next.understanding.questions).toEqual([]);
    expect(next.understanding.currentQuestionId).toBeNull();
    expect(next.understanding.answerApplications[0].appliedTo).toEqual([
      'scope.in[0]',
      'acceptance[0]',
    ]);
  });

  it('blocks confirmation while unknowns remain, then renders a draft after confirmation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wm-product-'));
    const ready = updateUnderstanding(base(), {
      goals: ['降低人工录入'],
      scope: { in: ['客户主字段'], out: [] },
      acceptance: [{ key: 'import-works', text: '可以导入文件', verification: 'TEST' }],
    });
    expect(() =>
      confirmUnderstanding({
        ...ready,
        understanding: { ...ready.understanding, unknowns: ['格式'] },
      }),
    ).toThrow();
    const confirmed = confirmUnderstanding(ready);
    expect(confirmed.status).toBe('READY_FOR_DRAFT');
    delete confirmed.understanding.prdReview;
    await saveProductRun(dir, confirmed);
    const draft = await writePrdDraft(dir, confirmed);
    expect(draft.status).toBe('PRD_DRAFT');
    expect(draft.prdDraftPath).toContain(`REQ-001-r${confirmed.revision}-prd-draft.md`);
    const markdown = await readFile(draft.prdDraftPath!, 'utf8');
    expect(markdown).toContain('## 验收标准');
    expect(markdown).not.toContain('## 用户场景');
    expect(markdown).not.toContain('## 非功能要求');
  });

  it('renders a risk-organized review draft and reuses the same criteria in a PRD candidate', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wm-product-'));
    const ready = confirmUnderstanding(updateUnderstanding(base(), reviewInput));
    await saveProductRun(dir, ready);
    const draft = await writePrdDraft(dir, await loadProductRun(dir, ready.requestId));
    const markdown = await readFile(draft.prdDraftPath!, 'utf8');
    expect(markdown.indexOf('### P1 批量导入')).toBeGreaterThan(-1);
    expect(markdown.indexOf('### P1 批量导入')).toBeLessThan(markdown.indexOf('### P2 查看结果'));
    expect(markdown).toContain('## 边界');
    expect(markdown).toContain('## 异常');
    expect(markdown).toContain('## 非功能要求');
    expect(markdown).not.toContain('## 外部依赖');
    expect(markdown).toContain('最大批次耗时受限（验收：import-latency）');
    expect(markdown).toContain('import-latency: 1,000 行的导入在 5 秒内返回结果（TEST）');
    const candidate = await buildCandidate(ready.projectId, {
      kind: 'PRD',
      file: draft.prdDraftPath!,
      requirementId: ready.requirementId!,
      knowledgeBaseId: '00000000-0000-4000-8000-000000000003',
      basisUnderstandingRevisionId: '00000000-0000-4000-8000-000000000004',
      deliveryScope: {
        participatingRoleIds: ['00000000-0000-4000-8000-000000000005'],
        requiredOutputKinds: ['IMPL'],
      },
      acceptance: draft.understanding.acceptance,
    });
    expect(candidate.body.acceptance).toEqual(reviewInput.acceptance);
    expect(Buffer.from(String(candidate.body.bodyBase64), 'base64').toString()).toBe(markdown);
  });

  it.each([
    ['unknown link', ['not-a-key'], 'not-a-key'],
    ['unlinked acceptance', ['import-rows'], 'result-summary'],
  ])('does not confirm a review draft with %s', (_, keys, errorKey) => {
    const run = updateUnderstanding(base(), {
      ...reviewInput,
      prdReview: {
        ...reviewInput.prdReview,
        scenarios: [{ ...reviewInput.prdReview.scenarios[1], acceptanceKeys: keys }],
      },
    });
    expect(() => confirmUnderstanding(run)).toThrow(String(errorKey));
  });

  it('requires formal verification methods only for the review path', () => {
    const { verification: _, ...incomplete } = reviewInput.acceptance[0]!;
    const acceptance = [incomplete, ...reviewInput.acceptance.slice(1)];
    expect(() => confirmUnderstanding(updateUnderstanding(base(), { acceptance }))).not.toThrow();
    expect(() =>
      confirmUnderstanding(updateUnderstanding(base(), { ...reviewInput, acceptance })),
    ).toThrow('verification');
  });

  it('requires reconfirmation after a review change and keeps the previous review draft', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wm-product-'));
    const ready = confirmUnderstanding(updateUnderstanding(base(), reviewInput));
    await saveProductRun(dir, ready);
    const first = await writePrdDraft(dir, ready);
    const firstText = await readFile(first.prdDraftPath!, 'utf8');
    const changed = updateUnderstanding(first, {
      prdReview: {
        ...reviewInput.prdReview,
        risks: [
          ...reviewInput.prdReview.risks,
          { kind: 'DEPENDENCY', text: '需保留导入结果供复查', acceptanceKeys: ['result-summary'] },
        ],
      },
    });
    await saveProductRun(dir, changed, first.revision);
    await expect(writePrdDraft(dir, changed)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    const confirmed = confirmUnderstanding(changed);
    await saveProductRun(dir, confirmed, changed.revision);
    const second = await writePrdDraft(dir, confirmed);
    expect(second.prdDraftPath).not.toBe(first.prdDraftPath);
    expect(await readFile(first.prdDraftPath!, 'utf8')).toBe(firstText);
    expect(await readFile(second.prdDraftPath!, 'utf8')).toContain('## 外部依赖');
  });

  it('rejects invalid priorities, risk kinds and duplicate links before saving', () => {
    const [scenario] = reviewInput.prdReview.scenarios;
    expect(() =>
      updateUnderstanding(base(), { prdReview: { scenarios: [{ ...scenario, priority: 'P0' }] } }),
    ).toThrow('prdReview.scenarios');
    expect(() =>
      updateUnderstanding(base(), {
        prdReview: { scenarios: [{ ...scenario, acceptanceKeys: ['import-rows', 'import-rows'] }] },
      }),
    ).toThrow('prdReview.scenarios');
    expect(() =>
      updateUnderstanding(base(), {
        prdReview: {
          ...reviewInput.prdReview,
          risks: [{ ...reviewInput.prdReview.risks[0], kind: 'NOT_SUPPORTED' }],
        },
      }),
    ).toThrow('prdReview.risks');
  });

  it('does not let an understanding update drop unanswered questions or overwrite history', () => {
    const first = question('q1');
    const second = { ...question('q2'), dependsOn: ['q1'] };
    const waiting = updateUnderstanding(base(), { questions: [first, second] });
    expect(() => updateUnderstanding(waiting, { questions: [] })).toThrow();
    expect(() => updateUnderstanding(waiting, { questions: [second, first] })).toThrow();
    expect(() => updateUnderstanding(waiting, { answerApplications: [] })).toThrow();
    expect(() => updateUnderstanding(base(), { questions: [second, first] })).toThrow();
    expect(() => answerQuestion(waiting, 'q2', '仅创建', ['scope.in'])).toThrow();

    const answered = answerQuestion(waiting, 'q1', ' 仅创建。 ', ['scope.in']);
    expect(answered.understanding.currentQuestionId).toBe('q2');
    expect(answered.understanding.answerApplications[0].answer).toBe(' 仅创建。 ');
    expect(answerQuestion(answered, 'q1', ' 仅创建。 ', ['scope.in'])).toBe(answered);
    expect(() => answerQuestion(answered, 'q1', '允许覆盖', ['scope.in'])).toThrow();
    expect(() => updateUnderstanding(answered, { questions: [second, first] })).toThrow();
  });

  it('preserves unknowns and evidence on partial updates and clears obsolete confirmation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wm-product-'));
    const waiting = updateUnderstanding(base(), {
      unknowns: ['格式'],
      evidenceRefs: [{ source: 'doc:import-rules', note: '只允许 CSV' }],
    });
    const understood = updateUnderstanding(waiting, { goals: ['减少录入'] });
    await saveProductRun(dir, understood);
    const restored = await loadProductRun(dir, understood.requestId);
    expect(restored.understanding).toMatchObject({
      unknowns: ['格式'],
      evidenceRefs: waiting.understanding.evidenceRefs,
    });
    expect(() => updateUnderstanding(restored, { evidenceRefs: [{ source: ' ' }] })).toThrow();
    expect(() => confirmUnderstanding(restored)).toThrow();

    const cleared = updateUnderstanding(restored, { unknowns: [] });
    await saveProductRun(dir, cleared, restored.revision);
    const confirmed = confirmUnderstanding(cleared);
    await saveProductRun(dir, confirmed, cleared.revision);
    expect(confirmUnderstanding(confirmed)).toBe(confirmed);
    const draft = await writePrdDraft(dir, confirmed);
    expect(await writePrdDraft(dir, draft)).toEqual(draft);
    const revised = updateUnderstanding(draft, { unknowns: ['是否支持历史数据'] });
    expect(revised.understanding.confirmedAt).toBeNull();
    expect(revised.prdDraftPath).toBeNull();
    expect(() => confirmUnderstanding(revised)).toThrow();
  });

  it('prevents parallel writes based on the same revision from losing an update', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wm-product-'));
    const run = base();
    await saveProductRun(dir, run);
    const left = updateUnderstanding(run, { facts: ['甲'] });
    const right = updateUnderstanding(run, { unknowns: ['乙'] });
    const settled = await Promise.allSettled([
      saveProductRun(dir, left, run.revision),
      saveProductRun(dir, right, run.revision),
    ]);
    expect(settled.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const conflict = settled.find((result) => result.status === 'rejected');
    expect(conflict?.reason).toMatchObject({ code: 'VERSION_CONFLICT' });
    const restored = await loadProductRun(dir, run.requestId);
    expect(restored).toEqual(settled[0].status === 'fulfilled' ? left : right);
  });

  it('reports an invalid state separately from a missing run and does not replace it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wm-product-'));
    const run = base();
    const directory = join(dir, '.workmesh', 'product');
    await mkdir(directory, { recursive: true });
    const file = join(directory, `${run.requestId}.json`);
    await expect(loadProductRun(dir, run.requestId)).rejects.toMatchObject({
      code: 'RESOURCE_NOT_FOUND',
    });
    await writeFile(file, '{');
    await expect(loadProductRun(dir, run.requestId)).rejects.toMatchObject({
      code: 'PROTOCOL_INVALID',
    });
    await expect(saveProductRun(dir, run)).rejects.toMatchObject({ code: 'PROTOCOL_INVALID' });
    expect(await readFile(file, 'utf8')).toBe('{');
  });

  it('does not overwrite an edited draft or advance state on an output conflict', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wm-product-'));
    const ready = confirmUnderstanding(base());
    await saveProductRun(dir, ready);
    const file = join(dir, 'handwritten.md');
    await writeFile(file, '产品手稿');
    await expect(writePrdDraft(dir, ready, file)).rejects.toMatchObject({
      code: 'LOCAL_MANAGED_FILE_MODIFIED',
    });
    expect(await readFile(file, 'utf8')).toBe('产品手稿');
    expect(await loadProductRun(dir, ready.requestId)).toEqual(ready);
  });

  it('preserves the selected brainstorm option and the original creation key across retries', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wm-product-'));
    const draft = createProductRun({ ...base(), mode: 'BRAINSTORM', requirementId: null });
    const selected = selectBrainstormOption(
      updateBrainstorm(draft, {
        options: [
          {
            id: 'csv',
            summary: 'CSV 导入',
            benefits: [],
            costs: [],
            risks: [],
            assumptions: [],
            evidenceRefs: [{ source: 'doc:import-rules' }],
            status: 'OPEN',
          },
        ],
      }),
      'csv',
    );
    await saveProductRun(dir, selected);
    const intent = {
      kind: 'PROMOTE' as const,
      requestId: draft.requestId,
      projectId: draft.projectId,
    };
    const attempts: string[] = [];
    const create = async (_: unknown, operationId: string) => {
      attempts.push(operationId);
      if (attempts.length === 1) throw new Error('connection lost');
      return { requirementId: base().requirementId!, requestId: 'request-2' };
    };
    await expect(submitProductRequirement(dir, intent, create)).rejects.toThrow('原 request');
    const pending = await loadProductRun(dir, draft.requestId);
    expect(pending).toMatchObject({
      mode: 'REQUIREMENT',
      requirementId: null,
      brainstorm: { selectedOptionId: 'csv' },
    });
    expect(() => updateUnderstanding(pending, { goals: ['新方向'] })).toThrow();
    const linked = await submitProductRequirement(dir, intent, create);
    expect(attempts).toEqual([attempts[0], attempts[0]]);
    expect(linked.run.understanding.evidenceRefs).toEqual([{ source: 'doc:import-rules' }]);
    expect((await submitProductRequirement(dir, intent, create)).run).toEqual(linked.run);
    expect(attempts).toHaveLength(2);
  });
});
