import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClarificationPage } from '@workmesh/shared';
import { ApiError } from '../api/client';
import { clarificationApi } from '../api/resources';
import { TaskClarificationPanel } from './TaskClarificationPanel';

const item: ClarificationPage['items'][number] = {
  id: 'question-1',
  version: 1,
  taskGeneration: 3,
  requirementGeneration: 5,
  question: '取消订单是否需要退款？',
  blocksTask: true,
  status: 'OPEN',
  snapshotId: null,
  dependsOnTaskId: null,
  author: { kind: 'AGENT', userId: 'agent-user', label: 'developer@example.test' },
  createdAt: '2026-11-22T01:00:00Z',
  latestResponse: null,
};
const page: ClarificationPage = {
  task: { version: 4, generation: 3, workStatus: 'BLOCKED' },
  canRespond: true,
  items: [item],
  nextCursor: null,
};

afterEach(() => vi.restoreAllMocks());

function open() {
  fireEvent.click(screen.getByRole('button', { name: '查看澄清问题' }));
}

async function draft(body: string) {
  fireEvent.click(await screen.findByRole('button', { name: '答复问题' }));
  fireEvent.change(screen.getByLabelText('答案或延期说明'), { target: { value: body } });
}

describe('task clarification panel', () => {
  it('reads on demand, submits the exact versions, then refreshes the task after confirmed recovery', async () => {
    const list = vi
      .spyOn(clarificationApi, 'list')
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce({
        ...page,
        task: { ...page.task, version: 5, workStatus: 'ACTIVE' },
        items: [{ ...item, version: 2, status: 'CONFIRMED' }],
      });
    const answer = vi.spyOn(clarificationApi, 'answer').mockResolvedValue({
      clarificationId: item.id,
      responseId: 'response-1',
      version: 2,
      taskVersion: 5,
      taskGeneration: 3,
      taskWorkStatus: 'ACTIVE',
      restoration: 'RESUMED',
      replayed: false,
    });
    const onTaskChanged = vi.fn().mockResolvedValue(undefined);
    render(<TaskClarificationPanel taskId="task-1" onTaskChanged={onTaskChanged} />);
    expect(list).not.toHaveBeenCalled();
    open();
    await draft('需要退款。');
    fireEvent.click(screen.getByRole('button', { name: '提交人工答复' }));
    expect(await screen.findByText(/已解除这次澄清造成的任务阻塞/)).toBeInTheDocument();
    expect(answer).toHaveBeenCalledExactlyOnceWith(
      'task-1',
      item.id,
      { expectedVersion: 1, expectedTaskVersion: 4, decision: 'CONFIRM', body: '需要退款。' },
      expect.any(String),
      expect.any(AbortSignal),
    );
    expect(onTaskChanged).toHaveBeenCalledOnce();
    expect(await screen.findByText(/已确认 · 当前代次/)).toBeInTheDocument();
  });

  it('does not apply an old draft to a newly read version after an uncertain submission', async () => {
    vi.spyOn(clarificationApi, 'list')
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce({
        ...page,
        items: [{ ...item, status: 'DEFERRED', version: 2 }],
      });
    const answer = vi.spyOn(clarificationApi, 'answer').mockRejectedValue(new Error('连接中断'));
    render(<TaskClarificationPanel taskId="task-1" onTaskChanged={vi.fn()} />);
    open();
    await draft('待与财务确认。');
    fireEvent.change(screen.getByLabelText('处理方式'), { target: { value: 'DEFER' } });
    fireEvent.click(screen.getByRole('button', { name: '提交人工答复' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('连接中断');
    fireEvent.click(screen.getByRole('button', { name: '刷新澄清' }));
    expect(await screen.findByText(/版本已变化/)).toBeVisible();
    expect(screen.getByRole('button', { name: '提交人工答复' })).toBeDisabled();
    expect(answer).toHaveBeenCalledOnce();
  });

  it('distinguishes denied reads from an empty history and hides responses to historical generations', async () => {
    vi.spyOn(clarificationApi, 'list')
      .mockRejectedValueOnce(new ApiError(404, 'RESOURCE_NOT_FOUND', '不可读取'))
      .mockResolvedValueOnce({ ...page, items: [{ ...item, taskGeneration: 2 }] });
    render(<TaskClarificationPanel taskId="task-1" onTaskChanged={vi.fn()} />);
    open();
    expect(await screen.findByRole('alert')).toHaveTextContent('不可读取');
    expect(screen.queryByText('尚未登记澄清。')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '刷新澄清' }));
    expect(await screen.findByText(/历史代次 2/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '答复问题' })).not.toBeInTheDocument();
  });

  it('ignores a delayed reply from a closed panel', async () => {
    let resolve!: (value: ClarificationPage) => void;
    const list = vi
      .spyOn(clarificationApi, 'list')
      .mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      )
      .mockResolvedValueOnce({ ...page, items: [] });
    render(<TaskClarificationPanel taskId="task-1" onTaskChanged={vi.fn()} />);
    open();
    await waitFor(() => expect(list).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('button', { name: '收起澄清问题' }));
    open();
    expect(await screen.findByText('尚未登记澄清。')).toBeInTheDocument();
    await act(async () => resolve(page));
    expect(screen.queryByText(item.question)).not.toBeInTheDocument();
  });
});
