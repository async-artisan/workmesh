import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { ReviewReworkContext } from '@workmesh/shared';
import { reviewDiscussionApi } from '../api/reviewDiscussions';
import { ARTIFACT_KIND_LABELS, labelFor } from '../lib/labels';

export function ReviewRework({
  reviewId,
  projectId,
  subjectDigest,
  refreshKey,
}: {
  reviewId: string;
  projectId: string;
  subjectDigest: string;
  refreshKey: number;
}) {
  const [value, setValue] = useState<ReviewReworkContext | null | 'unavailable'>(null);
  useEffect(() => {
    const controller = new AbortController();
    void reviewDiscussionApi
      .reworkContext(reviewId, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted)
          setValue(
            result && (result.reviewId !== reviewId || result.subjectDigest !== subjectDigest)
              ? 'unavailable'
              : result,
          );
      })
      .catch(() => {
        if (!controller.signal.aborted) setValue('unavailable');
      });
    return () => controller.abort();
  }, [reviewId, subjectDigest, refreshKey]);

  if (!value) return null;
  if (value === 'unavailable')
    return <p className="page-sub">暂未核对上一轮返修资料；请以本轮可读的证据作判断。</p>;
  return (
    <section className="detail-card" aria-label="本轮返修对照">
      <div className="detail-card-head">
        <h3>
          本轮返修对照{' '}
          <small>
            第 {value.previousGeneration} 代 → 第 {value.currentGeneration} 代
          </small>
        </h3>
        <Link
          to={`/reviews/${encodeURIComponent(value.previousReviewId)}?projectId=${encodeURIComponent(projectId)}`}
        >
          打开上一轮评审
        </Link>
      </div>
      <p className="task-row-meta">只比较两轮绑定的交付；上一轮签字不适用于本轮。</p>
      <h4>上一轮要求</h4>
      <ul className="detail-list">
        {value.requests.map(({ slotKey, comment }, index) => (
          <li key={`${slotKey}:${index}`}>
            <strong>{slotKey}：</strong>
            {comment ?? '未登记说明'}
          </li>
        ))}
      </ul>
      <h4>本轮回应</h4>
      {value.responses.length ? (
        <ul className="detail-list">
          {value.responses.map((item) => (
            <li key={item.id}>
              <strong>{item.title}：</strong>
              {item.excerpt}
            </li>
          ))}
        </ul>
      ) : (
        <p className="task-row-meta">尚无明确关联本轮的回应；到评审问题核对。</p>
      )}
      {value.moreResponses && (
        <p className="task-row-meta">仅展示最近 20 条本轮回应，完整记录见评审问题。</p>
      )}
      <h4>变化与待复验</h4>
      <p className="task-row-meta">
        {value.changedArtifactKinds === null
          ? '工件差异未能核对'
          : value.changedArtifactKinds.length
            ? `工件摘要变化：${value.changedArtifactKinds.map((kind) => labelFor(ARTIFACT_KIND_LABELS, kind)).join('、')}`
            : '未发现工件摘要变化'}
        。仍需核验本轮交付和证据。
      </p>
      <p className="task-row-meta">
        上轮问题仍未解决：{value.unresolvedCount} 项。回应或解决问题不代替复验和签字。
      </p>
      {value.acceptanceChanges === null ? (
        <p className="task-row-meta">两轮精确 PRD 条款不可比较；不能视为未变化。</p>
      ) : value.acceptanceChanges.length === 0 ? (
        <p className="task-row-meta">两轮绑定的验收条款未变化。</p>
      ) : (
        <ul className="detail-list" aria-label="变化的验收条款">
          {value.acceptanceChanges.map(({ key, before, after }) => (
            <li key={key}>
              <strong>
                {key} · {!before ? '新增' : !after ? '移除' : '修改'}
              </strong>
              {before && (
                <div>
                  上一轮：{before.text}（{before.verification}）
                </div>
              )}
              {after && (
                <div>
                  本轮：{after.text}（{after.verification}，待复验）
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
