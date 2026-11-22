import { ACCEPTANCE_KEY_PATTERN } from '@workmesh/shared';
import { validatePrdAcceptance } from './candidate';
import { CliError } from './errors';

const PRIORITIES = ['P1', 'P2', 'P3'] as const;
const RISK_SECTIONS = {
  BOUNDARY: '边界',
  EXCEPTION: '异常',
  NON_FUNCTIONAL: '非功能要求',
  DEPENDENCY: '外部依赖',
};

export type PrdReview = {
  scenarios: Array<{
    priority: (typeof PRIORITIES)[number];
    title: string;
    flow: string;
    acceptanceKeys: string[];
  }>;
  risks?: Array<{ kind: keyof typeof RISK_SECTIONS; text: string; acceptanceKeys: string[] }>;
};

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !value.includes('\0');
}

function references(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    new Set(value).size === value.length &&
    value.every((key) => typeof key === 'string' && ACCEPTANCE_KEY_PATTERN.test(key))
  );
}

export function validatePrdReviewShape(value: unknown, code: string): void {
  if (value == null) return;
  if (!record(value) || !Array.isArray(value.scenarios) || !value.scenarios.length)
    throw new CliError(code, 'prdReview.scenarios 必须至少有一个用户场景');
  const titles = new Set<string>();
  for (const scenario of value.scenarios) {
    if (
      !record(scenario) ||
      !PRIORITIES.some((priority) => priority === scenario.priority) ||
      !text(scenario.title) ||
      /[\r\n]/.test(scenario.title) ||
      titles.has(scenario.title.trim()) ||
      !text(scenario.flow) ||
      !references(scenario.acceptanceKeys)
    )
      throw new CliError(
        code,
        'prdReview.scenarios 每项须有唯一单行标题、P1/P2/P3、流程和验收 key',
      );
    titles.add(scenario.title.trim());
  }
  if (
    value.risks !== undefined &&
    (!Array.isArray(value.risks) ||
      value.risks.some(
        (risk) =>
          !record(risk) ||
          typeof risk.kind !== 'string' ||
          !Object.hasOwn(RISK_SECTIONS, risk.kind) ||
          !text(risk.text) ||
          !references(risk.acceptanceKeys),
      ))
  )
    throw new CliError(code, 'prdReview.risks 每项须有支持的风险类型、说明和验收 key');
}

export function validatePrdReview(review: PrdReview, acceptance: ReadonlyArray<{ key: string }>) {
  validatePrdAcceptance(acceptance);
  const unlinked = new Set(acceptance.map(({ key }) => key));
  const available = new Set(unlinked);
  for (const item of [...review.scenarios, ...(review.risks ?? [])]) {
    for (const key of item.acceptanceKeys) {
      if (!available.has(key))
        throw new CliError('VALIDATION_FAILED', `评审结构引用了未知验收：${key}`);
      unlinked.delete(key);
    }
  }
  if (unlinked.size)
    throw new CliError('VALIDATION_FAILED', `验收未关联到场景或风险：${[...unlinked].join('、')}`);
}

export function renderPrdReview(review: PrdReview): string {
  const scenarios = [...review.scenarios]
    .sort((a, b) => PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority))
    .map(
      ({ priority, title, flow, acceptanceKeys }) =>
        `### ${priority} ${title.trim()}\n\n${flow.trim()}\n\n- 验收：${acceptanceKeys.join('、')}`,
    );
  const sections = [`## 用户场景\n\n${scenarios.join('\n\n')}`];
  for (const [kind, heading] of Object.entries(RISK_SECTIONS)) {
    const lines = (review.risks ?? [])
      .filter((risk) => risk.kind === kind)
      .map(({ text, acceptanceKeys }) => `- ${text.trim()}（验收：${acceptanceKeys.join('、')}）`);
    if (lines.length) sections.push(`## ${heading}\n${lines.join('\n')}`);
  }
  return `${sections.join('\n\n')}\n\n`;
}
