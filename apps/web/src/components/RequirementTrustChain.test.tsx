import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import type { RequirementTrustChain as Chain } from '@workmesh/shared';
import { RequirementTrustChain } from './RequirementTrustChain';

const chain: Chain = {
  scope: 'FORMAL_FACT_CHAIN',
  checkedAt: '2026-11-10T01:00:00Z',
  subject: {
    requirementId: 'requirement',
    requirementGeneration: 4,
    currentUnderstandingRevisionId: 'understanding-revision',
    currentPrdRevisionId: 'prd-revision',
  },
  requirementGeneration: 4,
  status: 'GAPS',
  visibility: 'FULL',
  baselines: [
    { kind: 'UNDERSTANDING', state: 'CURRENT', seq: 1, title: '需求理解' },
    { kind: 'PRD', state: 'CURRENT', seq: 3, title: '产品需求 3' },
  ],
  tasks: [
    {
      taskId: 'task',
      taskGeneration: 5,
      stepLabel: '后端实现',
      state: 'PENDING',
      baselineRelation: 'CURRENT',
      artifactSetId: 'set',
      snapshotId: 'snapshot',
      reviewId: 'review',
      gapCodes: ['CODE_EVIDENCE_MISSING'],
    },
  ],
  acceptance: [{ key: 'A1', taskIds: ['task'], acceptedTaskIds: [] }],
  gaps: [{ code: 'CODE_EVIDENCE_MISSING', taskId: 'task' }],
  timeline: [
    {
      id: 'delivery',
      kind: 'DELIVERY',
      at: '2026-11-10T01:00:00Z',
      source: 'AGENT_SUBMITTED',
      applicability: 'CURRENT',
      label: '后端实现',
      actors: [{ kind: 'AGENT', userId: 'agent', label: 'dev@example.test' }],
      taskId: 'task',
      taskGeneration: 5,
      requirementGeneration: 4,
    },
    {
      id: 'decision',
      kind: 'DECISION',
      at: '2026-11-09T01:00:00Z',
      source: 'HUMAN_SIGNED',
      applicability: 'REVOKED',
      label: '旧交付',
      decision: 'APPROVE',
      actors: [{ kind: 'HUMAN', userId: 'human', label: 'owner@example.test' }],
      reviewId: 'review-old',
    },
    {
      id: 'withdraw',
      kind: 'WITHDRAWAL',
      at: '2026-11-09T02:00:00Z',
      source: 'PLATFORM_FACT',
      applicability: 'WITHDRAWN',
      label: 'PRD 2',
      actors: [],
    },
  ],
};

describe('requirement trust chain', () => {
  it('版本失效指向现有任务并保留未知依据，复验范围交QA且知悉不当修复', () => {
    const onTask = vi.fn();
    render(
      <RequirementTrustChain
        chain={{
          ...chain,
          tasks: [
            { ...chain.tasks[0], state: 'STALE', baselineRelation: 'STALE', snapshotId: null },
          ],
          gaps: [{ code: 'SNAPSHOT_STALE', taskId: 'task' }],
        }}
        onTask={onTask}
      />,
    );
    expect(screen.getByText(/建议处理角色：任务责任角色/)).toHaveTextContent('由 QA 判断复验范围');
    expect(screen.getByText(/当前登记任务第/)).toHaveTextContent('第 5 代');
    expect(screen.getByText(/当前登记任务第/)).toHaveTextContent('已关联快照 未提供');
    expect(screen.getByText(/这些标识不代表快照已与当前基线匹配/)).toBeInTheDocument();
    expect(screen.getByText(/确认知悉变更只记录收件，不表示已调整或已复验/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '定位 后端实现' }));
    expect(onTask).toHaveBeenCalledExactlyOnceWith('task');
    expect(screen.queryByRole('button', { name: /批准|自动复验/ })).not.toBeInTheDocument();
  });

  it('历史验收继续显示其原适用范围，不从缺口建议自动撤销批准', () => {
    render(
      <RequirementTrustChain
        chain={{
          ...chain,
          tasks: [
            { ...chain.tasks[0], state: 'ACCEPTED', baselineRelation: 'PRESERVED_ACCEPTANCE' },
          ],
        }}
        onTask={vi.fn()}
      />,
    );
    expect(screen.getByText(/原批准的适用范围继续保留/)).toHaveTextContent('快照来自历史需求代次');
    expect(screen.queryByRole('button', { name: /撤销/ })).not.toBeInTheDocument();
  });

  it('shows explicit current gaps with task and timeline actions without describing Agent reports as approval', () => {
    const onTask = vi.fn();
    const onTimeline = vi.fn();
    render(<RequirementTrustChain chain={chain} onTask={onTask} onTimeline={onTimeline} />);
    expect(screen.getByText('存在证据缺口')).toBeInTheDocument();
    expect(screen.getByText(/当前需求第 4 代/)).toBeInTheDocument();
    expect(screen.getByText(/历史批准不代表当前有效/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '定位 后端实现' }));
    expect(onTask).toHaveBeenCalledWith('task');
    fireEvent.click(screen.getByRole('button', { name: '展开信任链时间线（3）' }));
    expect(onTimeline).toHaveBeenCalledOnce();
  });
  it('renders formal fact provenance, unknown signer and revoked historical approval, with functional filters and deep links', () => {
    render(
      <MemoryRouter>
        <RequirementTrustChain chain={chain} mode="timeline" onTask={vi.fn()} />
      </MemoryRouter>,
    );
    const timeline = screen.getByRole('list', { name: '正式事实时间线' });
    expect(within(timeline).getByText(/Agent 提交/)).toBeInTheDocument();
    expect(within(timeline).getByText(/已撤销 · HUMAN 签字/)).toBeInTheDocument();
    expect(within(timeline).getByText('撤回操作人未记录；不推断签字人')).toBeInTheDocument();
    expect(within(timeline).getByRole('link', { name: '查看评审与证据' })).toHaveAttribute(
      'href',
      '/reviews/review-old',
    );
    fireEvent.change(screen.getByLabelText('信任链事件类型'), { target: { value: 'DECISION' } });
    expect(within(timeline).getAllByRole('listitem')).toHaveLength(1);
    expect(within(timeline).queryByText(/Agent 提交/)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('信任链关联状态'), { target: { value: 'CURRENT' } });
    expect(screen.getByText('当前筛选下没有已登记事实。')).toBeInTheDocument();
  });
  it('opens the exact historical delivery review and shows its registered binding', () => {
    render(
      <MemoryRouter>
        <RequirementTrustChain
          chain={{
            ...chain,
            timeline: [
              {
                ...chain.timeline[0],
                applicability: 'HISTORICAL',
                artifactSetId: 'set-historical',
                reviewId: 'review-historical',
                delivery: {
                  snapshotId: 'snapshot-historical',
                  workflowDefinitionRevisionId: 'workflow-historical',
                  manifestDigest: 'd'.repeat(64),
                },
              },
            ],
          }}
          mode="timeline"
          onTask={vi.fn()}
        />
      </MemoryRouter>,
    );
    const timeline = within(screen.getByRole('list', { name: '正式事实时间线' }));
    expect(timeline.getByText(/历史事实 · Agent 提交/)).toBeInTheDocument();
    expect(timeline.getByRole('link', { name: '查看评审与证据' })).toHaveAttribute(
      'href',
      '/reviews/review-historical',
    );
    fireEvent.click(timeline.getByText('查看交付绑定'));
    for (const value of [
      'set-historical',
      'snapshot-historical',
      'workflow-historical',
      'd'.repeat(64),
    ])
      expect(timeline.getByText(value)).toBeVisible();
  });
  it('does not infer a complete chain from an old response or partial visibility', () => {
    const view = render(<RequirementTrustChain onTask={vi.fn()} />);
    expect(screen.getByText(/当前平台未返回信任链诊断/)).toBeInTheDocument();
    view.rerender(
      <RequirementTrustChain
        chain={{ ...chain, visibility: 'PARTIAL', status: 'UNAVAILABLE' }}
        onTask={vi.fn()}
      />,
    );
    expect(screen.getByText('部分资料待核对')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('隐藏记录不会被计为已完成');
  });
});
