import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { ProjectBlocker, ProjectBlockerPage } from '@workmesh/shared';
import { ApiError } from '../api/client';
import { workbenchApi } from '../api/resources';
import { formatDateTime } from '../lib/datetime';

const REASONS = {
  CLARIFICATION_PENDING: '等待澄清答复',
  CLARIFICATION_CONFIRMED: '澄清已确认，任务仍未恢复',
  REVIEW_PENDING: '等待人工评审',
  REVIEW_UNAVAILABLE: '任务待评审，未找到对应的开放评审',
  REJECTED: '评审已拒绝',
  BLOCKED: '任务阻塞，尚无可核对的原因',
  PAUSED: '任务已暂停',
} satisfies Record<ProjectBlocker['reason'], string>;

function elapsed(since: string | null, checkedAt: string) {
  const start = since ? Date.parse(since) : NaN;
  const end = Date.parse(checkedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return '等待起点未知';
  const minutes = Math.floor((end - start) / 60_000);
  if (minutes < 60) return `已等待 ${minutes} 分钟`;
  if (minutes < 1440) return `已等待 ${Math.floor(minutes / 60)} 小时`;
  return `已等待 ${Math.floor(minutes / 1440)} 天`;
}

export function ProjectBlockers({ projectId }: { projectId: string }) {
  const [cursor, setCursor] = useState<string>();
  const [result, setResult] = useState<ProjectBlockerPage | null | 'unavailable' | 'forbidden'>(
    null,
  );
  useEffect(() => {
    const controller = new AbortController();
    setResult(null);
    void workbenchApi
      .projectBlockers(projectId, cursor, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted)
          setResult(value.projectId === projectId ? value : 'unavailable');
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setResult(
            error instanceof ApiError && error.status === 403 ? 'forbidden' : 'unavailable',
          );
      });
    return () => controller.abort();
  }, [projectId, cursor]);

  if (result === 'forbidden') return null;
  const project = encodeURIComponent(projectId);
  const items =
    !result || result === 'unavailable'
      ? []
      : [...result.items].sort(
          (left, right) =>
            (right.downstream?.total ?? -1) - (left.downstream?.total ?? -1) ||
            (left.since ?? '\uffff').localeCompare(right.since ?? '\uffff') ||
            left.taskId.localeCompare(right.taskId),
        );
  return (
    <section className="table-card" aria-label="项目阻塞与待推进">
      <div className="card-head">
        <h3>项目阻塞与待推进</h3>
      </div>
      <p className="page-sub">
        只列当前流程的阻塞、暂停与待评审任务；不包含正常的前置等待。当前批次按影响下游和等待时间排列。
      </p>
      {!result ? (
        <p role="status" className="page-sub">
          正在读取项目阻塞…
        </p>
      ) : result === 'unavailable' ? (
        <p className="page-sub">暂时无法核对项目阻塞；刷新项目后再查看，不能据此判断没有阻塞。</p>
      ) : (
        <>
          <p className="page-sub">
            {items.length
              ? `本批 ${items.length} 项 · `
              : cursor
                ? '本批暂无待推进任务 · '
                : '没有符合本清单范围的任务 · '}
            核对于 {formatDateTime(result.checkedAt)}
          </p>
          {items.length > 0 && (
            <ul className="detail-list">
              {items.map((item) => {
                const path = (id: string) =>
                  `/requirements/${encodeURIComponent(item.requirement.code)}?projectId=${project}&tab=tasks&taskId=${encodeURIComponent(id)}`;
                const clarification =
                  item.reason === 'CLARIFICATION_PENDING' ||
                  item.reason === 'CLARIFICATION_CONFIRMED';
                const review = item.reason === 'REVIEW_PENDING' || item.reason === 'REJECTED';
                const target =
                  review && item.targetId
                    ? `/reviews/${encodeURIComponent(item.targetId)}?projectId=${project}`
                    : `${path(item.taskId)}${clarification && item.targetId ? `&clarificationId=${encodeURIComponent(item.targetId)}` : ''}`;
                return (
                  <li key={item.taskId}>
                    <strong>
                      {item.requirement.code} · {item.requirement.title} · {item.step}
                    </strong>
                    <p className="task-row-meta">
                      {REASONS[item.reason]} · {elapsed(item.since, result.checkedAt)} ·
                      任务责任人：{item.responsibleUser}
                    </p>
                    <p className="task-row-meta">
                      {item.reason === 'REVIEW_PENDING'
                        ? item.waitingSlots.length
                          ? `待决定槽位：${item.waitingSlots.map((slot) => `${slot.key}（${[slot.assignee, slot.role].filter(Boolean).join(' / ') || '指派待核对'}）`).join('；')}`
                          : '没有可核对的待决定槽位，请项目管理员查看评审。'
                        : item.reason === 'CLARIFICATION_PENDING'
                          ? '由项目负责人或管理员答复。'
                          : '由任务责任人与项目管理员核对恢复条件。'}
                    </p>
                    <p className="task-row-meta">
                      {item.downstream
                        ? `影响 ${item.downstream.total} 个未完成下游任务`
                        : '下游依赖尚未核实'}
                    </p>
                    {item.downstream?.total ? (
                      <p className="task-row-meta">
                        {item.downstream.examples.map((node) => (
                          <Link key={node.taskId} className="ghost" to={path(node.taskId)}>
                            {node.step}
                          </Link>
                        ))}
                        {item.downstream.total > item.downstream.examples.length && (
                          <span>其他下游见需求详情</span>
                        )}
                      </p>
                    ) : null}
                    <Link className="ghost" to={target}>
                      {item.reason === 'CLARIFICATION_PENDING'
                        ? '打开待答复澄清'
                        : review
                          ? '打开对应评审'
                          : '打开任务核对'}
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
          <div className="toolbar">
            {cursor && (
              <button type="button" className="ghost" onClick={() => setCursor(undefined)}>
                回到首批
              </button>
            )}
            {result.nextCursor && (
              <button type="button" className="ghost" onClick={() => setCursor(result.nextCursor!)}>
                下一批
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
