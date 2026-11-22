import { describe, expect, it } from 'vitest';
import { compileWorkflowDefinition, type WorkflowPackageLock } from './workflow';
import type { RolePackageManifest } from './schemas';
import {
  buildSoftwareDeliveryWorkflowTemplate,
  buildStandardWorkflowTemplate,
  SOFTWARE_DELIVERY_ROLE_KEYS,
  SOFTWARE_DELIVERY_WORKFLOW_KEY,
  STANDARD_TEMPLATE_ROLE_KEYS,
  STANDARD_WORKFLOW_KEY,
  usedWorkflowRoleKeys,
} from './workflow-template';

const roleIdsByKey: Record<string, string> = {
  product: 'r-product',
  ui: 'r-ui',
  frontend: 'r-frontend',
  backend: 'r-backend',
  qa: 'r-qa',
  ops: 'r-ops',
};

function locksFor(roleKeys: readonly string[]): WorkflowPackageLock[] {
  return roleKeys.map((roleKey) => ({
    roleKey,
    packageId: `${roleKey}-pack`,
    version: '1.0.0',
    packageDigest: roleKey.length.toString(16).padStart(2, '0').repeat(32),
  }));
}

function contractsFor(roleKeys: readonly string[]): RolePackageManifest[] {
  const inputsByRole: Record<string, RolePackageManifest['inputs']> = {
    product: [
      {
        key: 'context',
        source: 'TASK_SNAPSHOT',
        kind: 'CONTEXT',
        required: true,
        contractVersion: '1.0',
      },
      {
        key: 'business-knowledge',
        source: 'KNOWLEDGE',
        kind: 'KNOWLEDGE',
        required: true,
        contractVersion: '1.0',
      },
    ],
    ui: [
      {
        key: 'context',
        source: 'TASK_SNAPSHOT',
        kind: 'CONTEXT',
        required: true,
        contractVersion: '1.0',
      },
      { key: 'prd', source: 'KNOWLEDGE', kind: 'PRD', required: true, contractVersion: '1.0' },
    ],
    frontend: [
      {
        key: 'context',
        source: 'TASK_SNAPSHOT',
        kind: 'CONTEXT',
        required: true,
        contractVersion: '1.0',
      },
      { key: 'prd', source: 'KNOWLEDGE', kind: 'PRD', required: true, contractVersion: '1.0' },
      {
        key: 'contract',
        source: 'KNOWLEDGE',
        kind: 'KNOWLEDGE',
        required: true,
        contractVersion: '1.0',
      },
      {
        key: 'design',
        source: 'KNOWLEDGE',
        kind: 'DESIGN',
        required: false,
        contractVersion: '1.0',
      },
    ],
    backend: [
      {
        key: 'context',
        source: 'TASK_SNAPSHOT',
        kind: 'CONTEXT',
        required: true,
        contractVersion: '1.0',
      },
      { key: 'prd', source: 'KNOWLEDGE', kind: 'PRD', required: true, contractVersion: '1.0' },
      {
        key: 'unit-card',
        source: 'KNOWLEDGE',
        kind: 'UNIT_CARD',
        required: true,
        contractVersion: '1.0',
      },
    ],
    qa: [
      {
        key: 'context',
        source: 'TASK_SNAPSHOT',
        kind: 'CONTEXT',
        required: true,
        contractVersion: '1.0',
      },
      { key: 'prd', source: 'KNOWLEDGE', kind: 'PRD', required: true, contractVersion: '1.0' },
      {
        key: 'contract',
        source: 'KNOWLEDGE',
        kind: 'KNOWLEDGE',
        required: false,
        contractVersion: '1.0',
      },
    ],
    ops: [
      {
        key: 'context',
        source: 'TASK_SNAPSHOT',
        kind: 'CONTEXT',
        required: true,
        contractVersion: '1.0',
      },
      { key: 'prd', source: 'KNOWLEDGE', kind: 'PRD', required: true, contractVersion: '1.0' },
      {
        key: 'unit-card',
        source: 'KNOWLEDGE',
        kind: 'UNIT_CARD',
        required: false,
        contractVersion: '1.0',
      },
    ],
  };
  const outputsByRole: Record<string, string[]> = {
    product: ['UNDERSTANDING', 'PRD'],
    ui: ['DESIGN', 'KNOWLEDGE'],
    frontend: ['IMPL'],
    backend: ['KNOWLEDGE', 'IMPL'],
    qa: ['CASES'],
    ops: ['RELEASE'],
  };
  return roleKeys.map((roleKey) => ({
    packageSchemaVersion: '1.1',
    id: `${roleKey}-pack`,
    version: '1.0.0',
    protocolVersion: '1.0',
    title: roleKey,
    roleKey,
    compatibility: {
      minCliVersion: '1.0.0',
      maxCliVersionExclusive: '2.0.0',
      contractVersion: '1.0',
    },
    inputs: inputsByRole[roleKey] ?? [],
    outputs: (outputsByRole[roleKey] ?? []).map((kind) => ({
      key: kind.toLowerCase(),
      channel: 'CANDIDATE',
      kind,
      contractVersion: '1.0',
    })),
    resources: [
      {
        id: 'guide',
        kind: 'prompt',
        path: 'guide.md',
        sha256: 'a'.repeat(64),
        byteLength: 1,
        mediaType: 'text/markdown',
      },
    ],
    agentEntries: [
      { host: 'codex', type: 'AGENTS_MD_POINTER', resourceId: 'guide', adapterVersion: '1.0.0' },
    ],
  }));
}

describe('standard workflow template', () => {
  it('compiles end to end with the default project roles and their package locks', async () => {
    const template = buildStandardWorkflowTemplate();
    const result = await compileWorkflowDefinition(template, {
      roleIdsByKey,
      packageLocks: locksFor(STANDARD_TEMPLATE_ROLE_KEYS),
      packageContracts: contractsFor(STANDARD_TEMPLATE_ROLE_KEYS),
    });
    expect(result.issues).toEqual([]);
    expect(result.valid).toBe(true);
    // IMPL 步骤必须由服务端派生代码评审闸门，模板不能自己声明 systemGates。
    expect(result.compiledRules?.systemGates).toEqual([
      { stepKey: 'impl', kind: 'CODE_REVIEW_EVIDENCE', required: true },
    ]);
    expect(result.compiledRules?.inputSources.map((source) => source.source)).toEqual(
      expect.arrayContaining(['TASK_SNAPSHOT', 'UPSTREAM_ARTIFACT', 'EXTERNAL_INPUT']),
    );
    expect(usedWorkflowRoleKeys(template)).toEqual([...STANDARD_TEMPLATE_ROLE_KEYS].sort());
  });

  it('uses the conventional workflow key and stays stable across rebuilds', () => {
    const first = buildStandardWorkflowTemplate();
    const second = buildStandardWorkflowTemplate();
    expect(first.workflowKey).toBe(STANDARD_WORKFLOW_KEY);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    // 每次返回新对象：页面编辑模板不能污染后续调用。
    expect(first).not.toBe(second);
  });

  it('fails compilation when a used role has no package lock', async () => {
    const result = await compileWorkflowDefinition(buildStandardWorkflowTemplate(), {
      roleIdsByKey,
      packageLocks: locksFor(['product', 'frontend', 'ops']),
      packageContracts: contractsFor(['product', 'frontend', 'ops']),
    });
    expect(result.valid).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toContain('WORKFLOW_PACKAGE_INCOMPATIBLE');
  });

  it('fails compilation when a used role does not exist in the project', async () => {
    const result = await compileWorkflowDefinition(buildStandardWorkflowTemplate(), {
      roleIdsByKey: { product: 'r-product', frontend: 'r-frontend', qa: 'r-qa' },
      packageLocks: locksFor(STANDARD_TEMPLATE_ROLE_KEYS),
      packageContracts: contractsFor(STANDARD_TEMPLATE_ROLE_KEYS),
    });
    expect(result.valid).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toContain('WORKFLOW_ROLE_UNKNOWN');
  });

  it('resolves a role that only appears in an approval slot', async () => {
    // 回归：仅被 roleSlots 引用的角色此前不进 resolvedRoles，
    // 创建流程实例时 roleSlotBinding 解析为 null，被误判成「角色与槽位声明不一致」。
    const base = buildStandardWorkflowTemplate();
    const steps = (base.steps as Array<Record<string, unknown>>).map((step) =>
      step.roleKey === 'qa'
        ? {
            ...step,
            roleKey: 'frontend',
            inputBindings: [
              { inputKey: 'prd', source: 'UPSTREAM_ARTIFACT', fromStepKey: 'prd' },
              { inputKey: 'contract', source: 'PUBLISHED_KNOWLEDGE', knowledgeKey: 'api-contract' },
            ],
          }
        : step,
    );
    const packageContracts = contractsFor(STANDARD_TEMPLATE_ROLE_KEYS).map((manifest) =>
      manifest.roleKey === 'frontend'
        ? {
            ...manifest,
            outputs: [
              ...manifest.outputs,
              {
                key: 'cases',
                channel: 'CANDIDATE',
                kind: 'CASES',
                contractVersion: '1.0' as const,
              },
            ],
          }
        : manifest,
    );
    const definition = {
      ...base,
      steps,
      roleSlots: [
        ...(base.roleSlots as unknown[]),
        { key: 'legal-signoff', roleKey: 'qa', kind: 'TASK_ACCEPTANCE' },
      ],
    };

    const result = await compileWorkflowDefinition(definition, {
      roleIdsByKey,
      packageLocks: locksFor(STANDARD_TEMPLATE_ROLE_KEYS),
      packageContracts,
    });

    expect(result.issues).toEqual([]);
    expect(result.valid).toBe(true);
    // qa 不再被任何步骤使用，只出现在槽位里，仍必须被解析出来。
    expect(result.compiledRules?.resolvedRoles).toContainEqual({
      stepKey: '',
      roleKey: 'qa',
      roleId: 'r-qa',
    });
    // 槽位角色同样计入 usedRoleKeys，因此也需要包锁（这里已提供）。
    expect(usedWorkflowRoleKeys(definition)).toContain('qa');
  });

  it('lets callers override the workflow key and title for a second definition', () => {
    const template = buildStandardWorkflowTemplate({
      workflowKey: 'fast-track',
      title: '快速通道',
    });
    expect(template.workflowKey).toBe('fast-track');
    expect(template.title).toBe('快速通道');
  });
});

describe('software delivery template', () => {
  it('requires the published PRD and Product/QA review only on the UI path', async () => {
    const template = buildSoftwareDeliveryWorkflowTemplate();
    const design = (template.steps as Array<Record<string, unknown>>).find(
      (step) => step.key === 'design',
    )!;
    expect(design).toMatchObject({
      prototypeRequired: true,
      baselinePolicy: 'PUBLISHED_PRD',
      deps: [],
      inputBindings: [{ inputKey: 'prd', source: 'PUBLISHED_PRD' }],
      gates: [{ mode: 'ALL', reviewerSlots: ['prototype-product', 'task-acceptance'] }],
    });
    const noUi = buildSoftwareDeliveryWorkflowTemplate({ excludeUi: true });
    expect(JSON.stringify(noUi)).not.toContain('prototype');
    design.gates = [{ mode: 'ALL', reviewerSlots: ['task-acceptance'] }];
    const result = await compileWorkflowDefinition(template, {
      roleIdsByKey,
      packageLocks: locksFor(SOFTWARE_DELIVERY_ROLE_KEYS),
      packageContracts: contractsFor(SOFTWARE_DELIVERY_ROLE_KEYS),
    });
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'WORKFLOW_PROTOTYPE_CONTRACT_INVALID' }),
      ]),
    );
  });

  it('allows early case design and requires execution evidence after both implementations and the cases', () => {
    const template = buildSoftwareDeliveryWorkflowTemplate();
    const steps = template.steps as Array<Record<string, unknown>>;
    expect(steps.find((step) => step.key === 'cases')).toMatchObject({
      displayName: '用例设计与覆盖',
      deps: ['prd'],
      outputKinds: ['CASES'],
    });
    expect(steps.find((step) => step.key === 'accept')).toMatchObject({
      displayName: '测试执行与结果',
      deps: ['backend', 'frontend', 'cases'],
      outputKinds: ['CASES'],
    });
    expect(template.roleSlots).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'TASK_ACCEPTANCE' })]),
    );
  });

  it('compiles with six roles and derives code review gates for both impl steps', async () => {
    const template = buildSoftwareDeliveryWorkflowTemplate();
    expect(template.workflowKey).toBe(SOFTWARE_DELIVERY_WORKFLOW_KEY);
    const result = await compileWorkflowDefinition(template, {
      roleIdsByKey,
      packageLocks: locksFor(SOFTWARE_DELIVERY_ROLE_KEYS),
      packageContracts: contractsFor(SOFTWARE_DELIVERY_ROLE_KEYS),
    });
    expect(result.issues).toEqual([]);
    expect(result.compiledRules?.systemGates.map((gate) => gate.stepKey)).toEqual([
      'backend',
      'frontend',
    ]);
    expect(result.compiledRules?.inputSources.map((source) => source.source)).toEqual(
      expect.arrayContaining(['TASK_SNAPSHOT', 'UPSTREAM_ARTIFACT', 'PUBLISHED_KNOWLEDGE']),
    );
    expect(result.compiledRules?.inputSources).toContainEqual({
      stepKey: 'design',
      inputKey: 'prd',
      required: true,
      source: 'PUBLISHED_PRD',
      reference: 'prd',
    });
    expect(usedWorkflowRoleKeys(template)).toEqual([...SOFTWARE_DELIVERY_ROLE_KEYS].sort());
  });

  it('excludes ui and removes the design step when design is reused', async () => {
    const template = buildSoftwareDeliveryWorkflowTemplate({ excludeUi: true });
    const steps = template.steps as Array<{ key: string }>;
    expect(steps.map((step) => step.key)).not.toContain('design');
    const result = await compileWorkflowDefinition(template, {
      roleIdsByKey,
      packageLocks: locksFor(['product', 'frontend', 'backend', 'qa', 'ops']),
      packageContracts: contractsFor(['product', 'frontend', 'backend', 'qa', 'ops']),
    });
    expect(result.issues).toEqual([]);
    expect(usedWorkflowRoleKeys(template)).toEqual(['backend', 'frontend', 'ops', 'product', 'qa']);
  });
});

describe('usedWorkflowRoleKeys', () => {
  it('collects step and role-slot roles once, sorted', () => {
    expect(
      usedWorkflowRoleKeys({
        steps: [{ roleKey: 'ops' }, { roleKey: 'product' }, { roleKey: 'ops' }],
        roleSlots: [{ roleKey: 'product' }],
      }),
    ).toEqual(['ops', 'product']);
  });

  it('returns an empty list for malformed input instead of throwing', () => {
    expect(usedWorkflowRoleKeys(null)).toEqual([]);
    expect(usedWorkflowRoleKeys('nope')).toEqual([]);
    expect(usedWorkflowRoleKeys({ steps: 'nope' })).toEqual([]);
  });
});
