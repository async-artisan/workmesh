import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, ArrowRight, Check } from 'lucide-react';
import {
  matchesPrototypeBasis,
  PROTOTYPE_MEDIA_TYPE,
  sha256Bytes,
  verifyPrototypeBundle,
} from '@workmesh/shared';
import { ApiError, formatApiError } from '../api/client';
import { formatDateTime } from '../lib/datetime';
import {
  artifactApi,
  base64ToUtf8,
  documentApi,
  requirementApi,
  repositoryApi,
  reviewApi,
  taskApi,
  workflowApi,
  type ArtifactContentView,
  type ArtifactSetView,
  type RequirementView,
  type ReviewSlot,
  type ReviewView,
  type RevisionView,
  type TaskView,
} from '../api/resources';
import { ConfirmationPrompt } from '../components/ConfirmationPrompt';
import { DiffViewer } from '../components/DiffViewer';
import type { DecisionArtifactSummary, DecisionSummaryData } from '../components/DecisionSummary';
import { EmptyState } from '../components/EmptyState';
import { FullValueDisclosure } from '../components/FullValueDisclosure';
import { ReviewDiscussions, type ReviewDiscussionSummary } from '../components/ReviewDiscussions';
import { ReviewRework } from '../components/ReviewRework';
import { AcceptanceEvidenceMatrix } from '../components/AcceptanceEvidenceMatrix';
import { CodeEvidenceStatus } from '../components/CodeEvidenceStatus';
import { VerificationEvidencePanel } from '../components/VerificationEvidencePanel';
import { useAuthStore } from '../store/auth';
import {
  ARTIFACT_KIND_LABELS,
  ARTIFACT_STORAGE_LABELS,
  DECISION_LABELS,
  EXECUTION_STATUS_LABELS,
  PHASE_LABELS,
  REVIEW_KIND_LABELS,
  REVIEW_STATUS_LABELS,
  STEP_LABELS,
  decisionImpact,
  labelFor,
  reviewRequiresCompleteEvidence,
  type ReviewDecisionValue,
} from '../lib/labels';
import { diffLines, diffSummary } from '../lib/diff';
import {
  formatReviewEvidenceBasisSummary,
  formatReviewEvidenceSummary,
  selectReviewEvidenceSummary,
  type ReviewEvidenceSummary,
} from '../lib/reviewEvidenceSummary';
type DecisionValue = ReviewDecisionValue;

type DocumentSubject = {
  documentId: string;
  revisionId: string;
  publishedRevisionId: string | null;
};

type Receipt = {
  decision: DecisionValue;
  slotKey: string;
  version: number;
  subjectDigest: string;
  at: string;
  actor: string;
};

/** 上下文数据源：只有真正读取成功才允许展示数据；失败/无权限不得退化成“空数组”。 */
type ContextKind = 'artifactSet' | 'requirement' | 'prd' | 'repositories';
type ContextStatus = 'idle' | 'loading' | 'loaded' | 'empty' | 'error' | 'forbidden';
type ContextErrorInfo = { message: string; detail?: string; requestId?: string };
type ContextState = { status: ContextStatus; error?: ContextErrorInfo };

const EMPTY_CONTEXTS: Record<ContextKind, ContextState> = {
  artifactSet: { status: 'idle' },
  requirement: { status: 'idle' },
  prd: { status: 'idle' },
  repositories: { status: 'idle' },
};

const CONTEXT_KIND_LABELS: Record<ContextKind, string> = {
  artifactSet: '交付物上下文',
  requirement: '需求上下文',
  prd: 'PRD 上下文',
  repositories: '仓库上下文',
};

/** 关键上下文：读取失败会直接影响“证据是否完整”的判断（PRD/仓库是补充证据）。 */
const CRITICAL_CONTEXTS: ContextKind[] = ['artifactSet', 'requirement'];

function documentSubjectOf(review: ReviewView): DocumentSubject | null {
  const subject = review.subject;
  if (!subject) return null;
  const documentId = subject.documentId;
  const revisionId = subject.revisionId;
  if (typeof documentId !== 'string' || typeof revisionId !== 'string') return null;
  return {
    documentId,
    revisionId,
    publishedRevisionId:
      typeof subject.currentPublishedRevisionId === 'string'
        ? subject.currentPublishedRevisionId
        : null,
  };
}

function shortDigest(value: string): string {
  return value.length > 12 ? `${value.slice(0, 12)}…` : value;
}

function shortDate(value: string): string {
  return formatDateTime(value);
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MiB`;
}

/** 把上下文请求失败映射成互斥状态：403 是权限边界，不诱导重试；其它才是可重试故障。 */
function toContextState(error: unknown): ContextState {
  const requestId = error instanceof ApiError ? error.requestId : undefined;
  const detail = formatApiError(error);
  if (error instanceof ApiError && error.status === 403) {
    return {
      status: 'forbidden',
      error: { message: '你没有查看该上下文的权限。', detail, requestId },
    };
  }
  return {
    status: 'error',
    error: { message: '暂时无法读取该上下文，请稍后重试。', detail, requestId },
  };
}

/** 确认摘要中的单个工件：名称与“介质 / 校验 / 截断”等关键事实都来自真实数据。 */
function artifactSummaryOf(
  artifact: ArtifactSetView['artifacts'][number],
): DecisionArtifactSummary {
  const passed = artifact.checks.filter((check) => check.passed).length;
  const name = artifact.summary ?? artifact.repoPath ?? artifact.mediaType;
  const details = [
    labelFor(ARTIFACT_STORAGE_LABELS, artifact.storage),
    artifact.mediaType,
    `校验 ${passed}/${artifact.checks.length}`,
    artifact.contentPreview?.truncated ? '正文预览已截断' : null,
    formatBytes(artifact.byteLength),
  ].filter((item): item is string => Boolean(item));
  return {
    label: `${labelFor(ARTIFACT_KIND_LABELS, artifact.kind)} · ${name}`,
    detail: details.join(' · '),
  };
}

function ContextLoading({ label }: { label: string }) {
  return (
    <div className="detail-card">
      <h3>{label}</h3>
      <p className="task-row-meta" role="status">
        正在读取{label}…
      </p>
    </div>
  );
}

function ContextFailureCard({
  title,
  description,
  failure,
  status,
  retryLabel,
  onRetry,
}: {
  title: string;
  description: string;
  failure?: ContextErrorInfo;
  status: 'error' | 'forbidden';
  retryLabel?: string;
  onRetry?: () => void;
}) {
  return (
    <div className="detail-card">
      <EmptyState
        title={title}
        description={failure?.message ?? description}
        hint={
          status === 'error'
            ? description
            : '这不是暂时故障，重试不会恢复；如需查看，请联系项目管理员开通该上下文的权限。'
        }
        variant={status === 'forbidden' ? 'no-access' : 'no-data'}
        actionLabel={status === 'error' && onRetry ? retryLabel : undefined}
        onAction={status === 'error' && onRetry ? onRetry : undefined}
      >
        {failure?.detail && (
          <details className="wm-error-state__details">
            <summary className="wm-error-state__summary">查看技术详情</summary>
            <pre className="wm-error-state__detail">{failure.detail}</pre>
          </details>
        )}
      </EmptyState>
    </div>
  );
}

function ContextEmptyCard({
  title,
  description,
  hint,
}: {
  title: string;
  description: string;
  hint?: string;
}) {
  return (
    <div className="detail-card">
      <EmptyState title={title} description={description} hint={hint} variant="no-data" />
    </div>
  );
}

/**
 * 决定页：左侧证据（正文 / 差异 / 验收 / 工件 / 上次决定），右侧决定。
 * 所有写操作仍由 ConfirmPrompt 签发一次性票据；页面不自行推断权限。
 *
 * 证据完整性边界：artifact-set 只内联 4 KiB contentPreview；页面可经受限内容接口读取完整
 * HOSTED 正文/下载，失败时保留阻断，不把预览伪造为全文。GIT_REF 只提供仓库/提交入口。
 */
export function ReviewDecision({
  reviewId: reviewIdProp,
  embedded = false,
  onDecisionCommitted,
}: {
  reviewId?: string;
  embedded?: boolean;
  /** 决定提交成功后的回调：工作台抽屉用它关闭抽屉并刷新待办列表。 */
  onDecisionCommitted?: () => void;
} = {}) {
  const navigate = useNavigate();
  const params = useParams<{ reviewId: string }>();
  const reviewId = reviewIdProp ?? params.reviewId;
  const user = useAuthStore((state) => state.user);

  const [review, setReview] = useState<ReviewView | null>(null);
  const [revision, setRevision] = useState<RevisionView | null>(null);
  const [content, setContent] = useState<{
    revisionId: string;
    text: string;
    sha256: string;
  } | null>(null);
  const [publishedText, setPublishedText] = useState<string | null>(null);
  const [artifactSet, setArtifactSet] = useState<ArtifactSetView | null>(null);
  const [artifactContents, setArtifactContents] = useState<
    Record<
      string,
      {
        status: 'idle' | 'loading' | 'loaded' | 'error';
        data?: ArtifactContentView;
        error?: string;
      }
    >
  >({});
  const [requirement, setRequirement] = useState<RequirementView | null>(null);
  const [task, setTask] = useState<TaskView | null>(null);
  const [taskStepKey, setTaskStepKey] = useState('');
  const [taskStepDisplayName, setTaskStepDisplayName] = useState<string | null>(null);
  const [repositories, setRepositories] = useState<Awaited<ReturnType<typeof repositoryApi.list>>>(
    [],
  );
  const [acceptance, setAcceptance] = useState<NonNullable<RevisionView['acceptance']>>([]);
  const [acceptancePrdRevisionId, setAcceptancePrdRevisionId] = useState<string | null>(null);
  const [acceptanceSummary, setAcceptanceSummary] = useState<ReviewEvidenceSummary | null>(null);
  const [discussionSummary, setDiscussionSummary] = useState<ReviewDiscussionSummary | null>(null);
  const viewIdentity = JSON.stringify([user?.id ?? null, reviewId]);
  const viewIdentityRef = useRef(viewIdentity);
  viewIdentityRef.current = viewIdentity;
  const requirementContextRequestRef = useRef(0);
  const prdContextRequestRef = useRef(0);
  const [contexts, setContexts] = useState<Record<ContextKind, ContextState>>(() => ({
    ...EMPTY_CONTEXTS,
  }));
  const [evidenceAcknowledged, setEvidenceAcknowledged] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [activeSlot, setActiveSlot] = useState<ReviewSlot | null>(null);
  const [decision, setDecision] = useState<DecisionValue>('APPROVE');
  const [comment, setComment] = useState('');
  const [pending, setPending] = useState<{
    viewIdentity: string;
    reviewId: string;
    version: number;
    subjectDigest: string;
    slot: ReviewSlot;
    decision: DecisionValue;
    comment: string;
  } | null>(null);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [copied, setCopied] = useState(false);

  function setContext(kind: ContextKind, next: ContextState) {
    setContexts((prev) => ({ ...prev, [kind]: next }));
  }

  async function fetchArtifactContent(
    artifact: ArtifactSetView['artifacts'][number],
  ): Promise<ArtifactContentView | null> {
    if (!artifactSet) return null;
    const identity = viewIdentity;
    const current = artifactContents[artifact.id];
    if (current?.status === 'loaded' && current.data) return current.data;
    setArtifactContents((prev) => ({
      ...prev,
      [artifact.id]: { ...prev[artifact.id], status: 'loading', error: undefined },
    }));
    try {
      const value = await artifactApi.content(artifactSet.id, artifact.id);
      if (identity !== viewIdentityRef.current) return null;
      setArtifactContents((prev) => ({
        ...prev,
        [artifact.id]: { status: 'loaded', data: value },
      }));
      return value;
    } catch (caught) {
      if (identity !== viewIdentityRef.current) return null;
      setArtifactContents((prev) => ({
        ...prev,
        [artifact.id]: { status: 'error', error: formatApiError(caught) },
      }));
      return null;
    }
  }

  async function loadFullArtifact(artifact: ArtifactSetView['artifacts'][number]) {
    await fetchArtifactContent(artifact);
  }

  async function downloadArtifact(artifact: ArtifactSetView['artifacts'][number]) {
    const value = await fetchArtifactContent(artifact);
    if (!value) return;
    const bytes =
      value.text !== null
        ? new TextEncoder().encode(value.text)
        : Uint8Array.from(atob(value.bodyBase64), (char) => char.charCodeAt(0));
    const blob = new Blob([bytes], { type: value.mediaType });
    if (typeof URL.createObjectURL !== 'function') return;
    const url = URL.createObjectURL(blob);
    const anchor = window.document.createElement('a');
    anchor.href = url;
    anchor.download = `${artifact.kind}-${artifact.id.slice(0, 8)}`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  async function downloadPrototype(artifact: ArtifactSetView['artifacts'][number]) {
    const archive = artifactSet?.prototype;
    if (!artifactSet || !archive || archive.artifactId !== artifact.id) return;
    const identity = viewIdentity;
    try {
      // Re-read authorization and the original bytes on each download.
      const content = await artifactApi.content(artifactSet.id, artifact.id);
      const bundle = Uint8Array.from(atob(content.bodyBase64), (char) => char.charCodeAt(0));
      const verified = await verifyPrototypeBundle(bundle);
      if (identity !== viewIdentityRef.current) return;
      if (
        content.artifactId !== artifact.id ||
        content.mediaType !== PROTOTYPE_MEDIA_TYPE ||
        bundle.length !== artifact.byteLength ||
        (await sha256Bytes(bundle)) !== artifact.sha256 ||
        !verified ||
        !matchesPrototypeBasis(verified, archive) ||
        verified.prototypeSha256 !== archive.prototypeSha256
      )
        throw new Error('下载内容与归档摘要不一致');
      if (identity !== viewIdentityRef.current || typeof URL.createObjectURL !== 'function') return;
      const url = URL.createObjectURL(
        new Blob([new Uint8Array(verified.bytes)], { type: 'application/octet-stream' }),
      );
      const anchor = window.document.createElement('a');
      anchor.href = url;
      anchor.download = `prototype-${verified.prototypeSha256.slice(0, 12)}.html`;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (caught) {
      if (identity === viewIdentityRef.current) setError(formatApiError(caught));
    }
  }

  async function openArtifact(artifact: ArtifactSetView['artifacts'][number]) {
    const value = await fetchArtifactContent(artifact);
    if (!value || typeof URL.createObjectURL !== 'function') return;
    const bytes =
      value.text !== null
        ? new TextEncoder().encode(value.text)
        : Uint8Array.from(atob(value.bodyBase64), (char) => char.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: value.mediaType }));
    window.open(url, '_blank', 'noopener,noreferrer');
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  /** 交付物上下文：artifactSet 是任务验收的关键证据，失败时保留失败状态而不是空数组。 */
  async function loadArtifactSetContext(
    reviewValue: ReviewView,
    alive: () => boolean = () => true,
  ) {
    if (!reviewValue.artifactSetId) {
      setContext('artifactSet', { status: 'empty' });
      return;
    }
    setContext('artifactSet', { status: 'loading' });
    try {
      const value = await artifactApi.get(reviewValue.artifactSetId);
      if (!alive()) return;
      setArtifactSet(value);
      setArtifactContents({});
      setContext('artifactSet', { status: 'loaded' });
      return value;
    } catch (caught) {
      if (!alive()) return;
      setContext('artifactSet', toContextState(caught));
    }
  }

  /** 仓库上下文：只用于核对 GIT_REF 与“打开原工件”链接，是补充证据。 */
  async function loadRepositoryContext(reviewValue: ReviewView, alive: () => boolean = () => true) {
    setContext('repositories', { status: 'loading' });
    try {
      const list = await repositoryApi.list(reviewValue.projectId);
      if (!alive()) return;
      setRepositories(list);
      setContext('repositories', { status: list.length > 0 ? 'loaded' : 'empty' });
    } catch (caught) {
      if (!alive()) return;
      setContext('repositories', toContextState(caught));
    }
  }

  /** PRD 上下文：已发布 PRD 的验收标准；未绑定与读取失败是两种不同状态。 */
  async function loadPrdContext(
    reviewValue: ReviewView,
    requirementId: string | null,
    alive: () => boolean = () => true,
    boundPrototype?: ArtifactSetView['prototype'],
  ) {
    if (!alive()) return;
    const requestId = ++prdContextRequestRef.current;
    const current = () => alive() && prdContextRequestRef.current === requestId;
    if (!current()) return;
    setAcceptance([]);
    setAcceptancePrdRevisionId(null);
    if (boundPrototype === null) {
      setContext('prd', {
        status: 'forbidden',
        error: { message: '原型的绑定 PRD 无法核对或不可读。' },
      });
      return;
    }
    if (!requirementId && !boundPrototype) {
      setContext('prd', { status: 'empty' });
      return;
    }
    setContext('prd', { status: 'loading' });
    try {
      if (boundPrototype) {
        if (!Array.isArray(boundPrototype.prdAcceptance) || !boundPrototype.prdAcceptance.length)
          throw new Error('无法核对原型绑定的 PRD 验收条款。');
        setAcceptance(boundPrototype.prdAcceptance);
        setAcceptancePrdRevisionId(boundPrototype.prdRevisionId);
        setContext('prd', { status: 'loaded' });
        return;
      }
      const page = await documentApi.publishedPrds(reviewValue.projectId, requirementId!);
      if (!current()) return;
      if (!Number.isSafeInteger(page.total) || page.total < 0 || !Array.isArray(page.items))
        throw new Error('PRD 概要读取结果不完整，无法确认验收范围，请刷新后重试。');
      if (page.total > 1)
        throw new Error('该需求有多份已发布 PRD，无法确定本次验收基线；请管理员确认。');
      if (page.items.length !== page.total)
        throw new Error('PRD 概要读取结果不完整，无法确认验收范围，请刷新后重试。');
      if (page.total === 0) {
        setContext('prd', { status: 'empty' });
        return;
      }
      const { document, publishedRevision } = page.items[0]!;
      if (
        !document ||
        !publishedRevision ||
        !document.id ||
        !publishedRevision.id ||
        document.projectId !== reviewValue.projectId ||
        document.requirementId !== requirementId ||
        document.kind !== 'PRD' ||
        document.archivedAt !== null ||
        document.currentPublishedRevisionId !== publishedRevision.id ||
        publishedRevision.documentId !== document.id
      )
        throw new Error('PRD 发布资料已变化或读取结果不一致，请刷新后重新确认验收范围。');
      const metadata = await documentApi.revisionMetadata(document.id, publishedRevision.id);
      if (!current()) return;
      if (
        metadata.id !== publishedRevision.id ||
        metadata.documentId !== document.id ||
        metadata.state !== 'PUBLISHED'
      )
        throw new Error('PRD 发布版本已变化，请刷新后重新确认验收范围。');
      setAcceptance(metadata.acceptance ?? []);
      setAcceptancePrdRevisionId(metadata.id);
      setContext('prd', { status: 'loaded' });
    } catch (caught) {
      if (!current()) return;
      setContext('prd', toContextState(caught));
    }
  }

  /** 需求上下文：任务 → 流程实例 → 需求；任何一步失败都不覆盖已有成功数据。 */
  async function loadRequirementContext(
    reviewValue: ReviewView,
    alive: () => boolean = () => true,
    boundPrototype?: ArtifactSetView['prototype'],
  ) {
    if (!alive()) return;
    const requestId = ++requirementContextRequestRef.current;
    const current = () => alive() && requirementContextRequestRef.current === requestId;
    if (!reviewValue.taskId) {
      setContext('requirement', { status: reviewValue.requirement ? 'loaded' : 'empty' });
      return;
    }
    setContext('requirement', { status: 'loading' });
    setContext('prd', { status: 'loading' });
    try {
      const taskValue = await taskApi.get(reviewValue.taskId);
      if (!current()) return;
      const instance = await workflowApi.instance(taskValue.workflowInstanceId);
      if (!current()) return;
      const requirementDetail = await requirementApi.detail(
        reviewValue.projectId,
        instance.requirementId,
      );
      if (!current()) return;
      const stepKey =
        requirementDetail.tasks.find((item) => item.id === reviewValue.taskId)?.stepKey ??
        taskValue.stepKey;
      setTask(taskValue);
      setRequirement(requirementDetail.requirement);
      setTaskStepKey(stepKey);
      setTaskStepDisplayName(
        requirementDetail.tasks.find((item) => item.id === reviewValue.taskId)?.stepDisplayName ??
          taskValue.stepDisplayName ??
          reviewValue.stepDisplayName ??
          null,
      );
      setContext('requirement', { status: 'loaded' });
      await loadPrdContext(reviewValue, requirementDetail.requirement.id, current, boundPrototype);
    } catch (caught) {
      if (!current()) return;
      setContext('requirement', toContextState(caught));
      setContext('prd', { status: 'idle' });
    }
  }

  useEffect(() => {
    if (!reviewId) return;
    let alive = true;
    requirementContextRequestRef.current += 1;
    prdContextRequestRef.current += 1;
    const isAlive = () => alive;
    setLoading(true);
    setError('');
    setReview(null);
    setRevision(null);
    setContent(null);
    setPublishedText(null);
    setArtifactSet(null);
    setArtifactContents({});
    setRequirement(null);
    setTask(null);
    setTaskStepKey('');
    setTaskStepDisplayName(null);
    setRepositories([]);
    setAcceptance([]);
    setAcceptancePrdRevisionId(null);
    setContexts({ ...EMPTY_CONTEXTS });
    setAcceptanceSummary(null);
    setDiscussionSummary(null);
    setEvidenceAcknowledged(false);
    setActiveSlot(null);
    setPending(null);
    setComment('');
    setReceipt(null);

    async function load() {
      const value = await reviewApi.get(reviewId!);
      if (!alive) return;
      setReview(value);

      const subject = documentSubjectOf(value);
      if (subject) {
        const metadata = await documentApi.revisionMetadata(subject.documentId, subject.revisionId);
        if (!alive) return;
        const body = await documentApi.content(subject.revisionId);
        if (!alive) return;
        let baseText: string | null = null;
        if (subject.publishedRevisionId && subject.publishedRevisionId !== subject.revisionId) {
          const published = await documentApi.content(subject.publishedRevisionId);
          baseText = base64ToUtf8(published.bodyBase64);
        }
        if (!alive) return;
        setRevision(metadata);
        setContent({
          revisionId: subject.revisionId,
          text: base64ToUtf8(body.bodyBase64),
          sha256: body.sha256,
        });
        setPublishedText(baseText);
        // 文档评审的正文由 content 接口完整返回，不受 4 KiB 预览限制。
        setContext('requirement', { status: value.requirement ? 'loaded' : 'idle' });
        return;
      }

      if (value.artifactSetId || value.taskId) {
        const set = await loadArtifactSetContext(value, isAlive);
        if (!alive) return;
        // 仓库与 PRD 都是补充证据；并行读取，失败只影响各自上下文卡片。
        await Promise.all([
          loadRepositoryContext(value, isAlive),
          loadRequirementContext(value, isAlive, set?.prototype),
        ]);
        return;
      }

      setContext('artifactSet', { status: 'empty' });
      setContext('requirement', { status: value.requirement ? 'loaded' : 'empty' });
    }

    load()
      .catch((caught: unknown) => {
        if (alive) setError(formatApiError(caught));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });

    return () => {
      alive = false;
      requirementContextRequestRef.current += 1;
      prdContextRequestRef.current += 1;
    };
  }, [reviewId, user?.id]);

  const diffStats = useMemo(() => {
    if (!content || publishedText === null) return null;
    try {
      return diffSummary(diffLines(publishedText, content.text));
    } catch {
      // 超长文档的差异由 DiffViewer 显示可见降级原因；摘要处不能伪造统计。
      return null;
    }
  }, [content, publishedText]);

  const subjectLabel =
    revision?.title ||
    taskStepDisplayName?.trim() ||
    (taskStepKey ? (STEP_LABELS[taskStepKey] ?? taskStepKey) : '') ||
    (review?.kind ? labelFor(REVIEW_KIND_LABELS, review.kind) : '评审对象');
  const requirementLabel = requirement ? `${requirement.code} · ${requirement.title}` : '';

  async function refreshTaskContext(taskId: string, projectId: string) {
    try {
      const refreshedTask = await taskApi.get(taskId);
      setTask(refreshedTask);
      setTaskStepKey(refreshedTask.stepKey);
      setTaskStepDisplayName(refreshedTask.stepDisplayName ?? review?.stepDisplayName ?? null);

      try {
        const instance = await workflowApi.instance(refreshedTask.workflowInstanceId);
        const requirementDetail = await requirementApi.detail(projectId, instance.requirementId);
        setRequirement(requirementDetail.requirement);
        setTaskStepKey(
          requirementDetail.tasks.find((item) => item.id === taskId)?.stepKey ??
            refreshedTask.stepKey,
        );
        setTaskStepDisplayName(
          requirementDetail.tasks.find((item) => item.id === taskId)?.stepDisplayName ??
            refreshedTask.stepDisplayName ??
            review?.stepDisplayName ??
            null,
        );
      } catch {
        // 需求上下文是补充信息；保留已刷新的任务状态。
      }
    } catch {
      // 审批已成功；刷新失败时保留页面已有上下文和审批回执。
    }
  }

  async function submitDecision(confirmation: { ticketId: string; ticketSecret: string }) {
    if (!review || !pending) throw new Error('缺少评审目标');
    if (
      pending.reviewId !== review.id ||
      pending.viewIdentity !== viewIdentity ||
      pending.version !== review.version ||
      pending.subjectDigest !== review.subjectDigest ||
      viewIdentity !== viewIdentityRef.current
    )
      throw new Error('评审对象或版本已变化，请重新核对摘要后作出决定');
    const identity = viewIdentity;
    if (
      (pending.decision === 'CHANGES_REQUESTED' || pending.decision === 'REJECT') &&
      !pending.comment.trim()
    )
      throw new Error('要求修改或驳回时必须填写说明');
    const result = await reviewApi.decide(review.id, {
      slotId: pending.slot.id,
      decision: pending.decision,
      expectedVersion: review.version,
      comment: pending.comment.trim() || undefined,
      confirmation,
    });
    if (identity !== viewIdentityRef.current) return;
    setReview(result.review);
    setReceipt({
      decision: pending.decision,
      slotKey: pending.slot.slotKey,
      version: review.version,
      subjectDigest: review.subjectDigest,
      at: formatDateTime(new Date()),
      actor: user?.email ?? '当前用户',
    });
    setPending(null);
    setActiveSlot(null);
    setComment('');
    setError('');
    if (review.taskId) await refreshTaskContext(review.taskId, review.projectId);
    // 抽屉场景：提交成功后通知工作台关闭抽屉并刷新待办，避免用户再手动刷新。
    onDecisionCommitted?.();
  }

  async function copyReceipt() {
    if (!receipt) return;
    const text = `${labelFor(DECISION_LABELS, receipt.decision)} · ${subjectLabel} · v${receipt.version} · ${shortDigest(receipt.subjectDigest)} · ${receipt.at} · ${receipt.actor}`;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  if (loading && !review) {
    return (
      <section role="status" aria-live="polite" aria-busy="true">
        <span className="visually-hidden">正在读取评审…</span>
        <header className="page-head">
          <div>
            <div className="skeleton-line" />
            <div className="skeleton-line short" />
          </div>
        </header>
        <div className="detail-card">
          <div className="skeleton-line" />
          <div className="skeleton-line" />
        </div>
      </section>
    );
  }

  if (error && !review) {
    return (
      <section>
        <header className="page-head">
          <div>
            <h2>评审决定</h2>
            <p className="page-sub">无法打开这条评审。</p>
          </div>
          <div className="page-actions">
            <button className="ghost" onClick={() => navigate('/reviews')}>
              <ArrowLeft size={14} />
              返回评审
            </button>
          </div>
        </header>
        <p className="error" role="alert">
          {error}
        </p>
      </section>
    );
  }

  if (!review || review.id !== reviewId) return null;

  const currentPending =
    pending &&
    pending.viewIdentity === viewIdentity &&
    pending.reviewId === review.id &&
    pending.version === review.version &&
    pending.subjectDigest === review.subjectDigest
      ? pending
      : null;

  const open = review.status === 'OPEN';
  const actionableSlots = review.slots.filter((slot) => slot.viewerCanDecide && open);
  const isTaskEvidence = Boolean(review.artifactSetId || review.taskId);
  const contextRequirementLabel = requirement
    ? `${requirement.code} · ${requirement.title}`
    : review.requirement
      ? `${review.requirement.code} · ${review.requirement.title}`
      : '';

  // ---- 证据完整性 ----
  const truncatedArtifacts = (artifactSet?.artifacts ?? []).filter(
    (artifact) => artifact.contentPreview?.truncated,
  );
  const unresolvedTruncatedArtifacts = truncatedArtifacts.filter(
    (artifact) => artifactContents[artifact.id]?.status !== 'loaded',
  );
  const criticalContextStates = CRITICAL_CONTEXTS.map((kind) => ({
    kind,
    status: contexts[kind].status,
  }));
  const criticalLoading = criticalContextStates.some((item) => item.status === 'loading');
  const criticalFailures = criticalContextStates.filter(
    (item) => item.status === 'error' || item.status === 'forbidden',
  );
  const evidenceIssues: string[] = [];
  if (unresolvedTruncatedArtifacts.length > 0)
    evidenceIssues.push(`${unresolvedTruncatedArtifacts.length} 条工件正文只有截断预览`);
  for (const failure of criticalFailures) {
    evidenceIssues.push(
      `${CONTEXT_KIND_LABELS[failure.kind]}${failure.status === 'forbidden' ? '无权查看' : '读取失败'}`,
    );
  }
  const evidenceIncomplete = evidenceIssues.length > 0;
  // 服务端已知的硬性拒收条件：代码交付缺人类代码评审证据时批准必然被拒。
  // 不并入 evidenceIssues 的“勾选确认后仍可批准”通道——这里批准直接不可用。
  const codeReviewMissing = Boolean(
    artifactSet?.codeReview?.required && !artifactSet.codeReview.acceptable,
  );
  const prototype = artifactSet?.prototype;
  const prototypeUnavailable =
    artifactSet?.artifacts.some((artifact) => artifact.mediaType === PROTOTYPE_MEDIA_TYPE) &&
    prototype?.applicability !== 'CURRENT';
  const hasDocumentEvidence = Boolean(content);
  const hasArtifactEvidence = Boolean(artifactSet && artifactSet.artifacts.length > 0);
  const evidenceAbsent =
    !hasDocumentEvidence && !hasArtifactEvidence && !criticalLoading && !evidenceIncomplete;
  const evidenceLoadBlocked =
    reviewRequiresCompleteEvidence(review.kind) && unresolvedTruncatedArtifacts.length > 0;
  const requiresEvidenceAck =
    reviewRequiresCompleteEvidence(review.kind) && evidenceIncomplete && !evidenceLoadBlocked;

  const evidenceScopeKey = JSON.stringify([
    user?.id,
    review.id,
    review.version,
    review.subjectDigest,
    artifactSet?.id,
    artifactSet?.manifestDigest,
    artifactSet?.snapshotId,
    acceptancePrdRevisionId,
  ]);
  const currentAcceptanceSummary = selectReviewEvidenceSummary(acceptanceSummary, evidenceScopeKey);
  const acceptanceText = !isTaskEvidence
    ? '文档评审：请核对本修订正文、差异及验收条款。'
    : contexts.prd.status === 'error' || contexts.prd.status === 'forbidden'
      ? '验收范围未知：PRD 上下文未能读取，请重试或请有权限的评审人核对。'
      : contexts.prd.status === 'empty'
        ? '没有已发布 PRD 可供对照，验收范围待人工确认。'
        : contexts.prd.status !== 'loaded'
          ? '正在读取 PRD 上下文，验收报告待确认。'
          : acceptance.length === 0
            ? '已发布 PRD 没有结构化验收标准，验收范围待人工确认。'
            : currentAcceptanceSummary
              ? formatReviewEvidenceSummary(currentAcceptanceSummary)
              : '正在读取完整质量包，验收报告待确认。';
  const basisText = !isTaskEvidence
    ? '本页展示指定文档修订；人工决定只适用于当前评审对象及版本。'
    : currentAcceptanceSummary
      ? formatReviewEvidenceBasisSummary(currentAcceptanceSummary)
      : '证据版本依据待核对，尚不能确认与当前验收范围匹配。';
  const codeReviewText = codeReviewMissing
    ? '必需的人类代码评审证据未满足；原有批准门禁仍生效。'
    : contexts.artifactSet.status === 'error' || contexts.artifactSet.status === 'forbidden'
      ? '交付物上下文未读取，代码评审要求与证据待确认。'
      : artifactSet?.codeReview?.required
        ? '服务端确认当前代码评审要求已满足；这不代表验收报告通过。'
        : '当前已读对象未要求额外代码评审门禁。';
  const currentDiscussionSummary =
    discussionSummary?.scopeKey === evidenceScopeKey ? discussionSummary : null;
  const discussionText =
    !currentDiscussionSummary || currentDiscussionSummary.status === 'LOADING'
      ? '正在读取评审问题，未解决数量待确认。'
      : currentDiscussionSummary.status === 'ERROR'
        ? '问题读取失败，未解决数量未知；请在问题区重试。'
        : currentDiscussionSummary.status === 'STALE'
          ? `问题刷新失败；上次读取有 ${currentDiscussionSummary.unresolvedCount ?? '未知数量的'} 个未解决问题，当前数量待确认。`
          : `服务端当前可见范围内有 ${currentDiscussionSummary.unresolvedCount} 个未解决问题；问题解决与正式批准分别记录。`;
  const formalDecisionText = open
    ? `当前评审 v${review.version} 等待 HUMAN 在分配的槽位作出正式决定；报告或问题状态不会代替签字。`
    : `当前评审 v${review.version} 已${labelFor(REVIEW_STATUS_LABELS, review.status)}；原决定保留其对象与版本范围。`;

  // ---- 确认摘要数据（全部来自真实已加载数据）----
  const allChecks = (artifactSet?.artifacts ?? []).flatMap((artifact) => artifact.checks);
  const checksSummary =
    allChecks.length > 0
      ? {
          passed: allChecks.filter((check) => check.passed).length,
          total: allChecks.length,
          failed: allChecks.filter((check) => !check.passed).length,
        }
      : undefined;
  const codeRefs = artifactSet
    ? artifactSet.artifacts.filter((artifact) => artifact.storage === 'GIT_REF').length
    : undefined;
  const summaryArtifacts: DecisionArtifactSummary[] = [];
  if (revision) {
    summaryArtifacts.push({
      label: `文档修订 v${revision.seq}`,
      detail: `${revision.title} · ${formatBytes(revision.byteLength)}`,
    });
  }
  if (revision && publishedText !== null) {
    summaryArtifacts.push({
      label: '与已发布版本的差异',
      detail: diffStats
        ? `+${diffStats.added} / -${diffStats.removed}`
        : '差异未计算（文档过长或正在读取）',
    });
  }
  const acceptanceCount = revision?.acceptance?.length ?? acceptance.length;
  if (acceptanceCount > 0) {
    summaryArtifacts.push({ label: '验收标准', detail: `${acceptanceCount} 项` });
  }
  for (const artifact of artifactSet?.artifacts ?? []) {
    summaryArtifacts.push(
      prototype?.artifactId === artifact.id
        ? {
            label: '原型（静态核对，不代表功能通过）',
            detail: `PRD ${shortDigest(prototype.prdSha256)} · HTML ${shortDigest(prototype.prototypeSha256)}`,
          }
        : artifactSummaryOf(artifact),
    );
  }
  if (summaryArtifacts.length === 0 && content) {
    summaryArtifacts.push({ label: '文档正文', detail: `${content.text.length} 字符` });
  }

  function decisionSummaryFor(value: {
    slot: ReviewSlot;
    decision: DecisionValue;
    comment: string;
  }): DecisionSummaryData {
    const roleSuffix =
      !prototype && review!.role?.title
        ? ` · ${review!.role.title}`
        : value.slot.requiredRoleId
          ? ' · 按角色指派'
          : ' · 按个人指派';
    return {
      decision: value.decision,
      subject: contextRequirementLabel || revision?.title || subjectLabel,
      reviewKindLabel: labelFor(REVIEW_KIND_LABELS, review!.kind),
      slotLabel: `${value.slot.slotKey}${roleSuffix}`,
      version: review!.version,
      artifacts: summaryArtifacts,
      checks: checksSummary,
      codeRefs,
      comment: value.comment,
      impact: decisionImpact(value.decision, review!.kind),
      evidenceNote: evidenceIncomplete
        ? `证据不完整：${evidenceIssues.join('；')}。${
            value.decision === 'APPROVE'
              ? evidenceAcknowledged
                ? '你已确认在不完整证据下继续批准。'
                : '批准前必须勾选“我已知晓证据不完整，仍继续批准”。'
              : '请在确认前自行判断证据是否足以支持该决定。'
          }`
        : undefined,
      evidenceOverview: { acceptanceText, basisText, discussionText, codeReviewText },
    };
  }

  function repositoryOf(artifact: ArtifactSetView['artifacts'][number]) {
    return repositories.find((repo) => repo.id === artifact.projectRepositoryId) ?? null;
  }

  // ---- 上下文卡片渲染助手：加载 / 失败 / 无权限 / 空态互斥 ----
  function contextLoading(kind: ContextKind, label: string) {
    if (contexts[kind].status !== 'loading') return null;
    return <ContextLoading label={label} />;
  }

  function contextFailure(
    kind: ContextKind,
    title: string,
    description: string,
    retryLabel: string,
    onRetry?: () => void,
  ) {
    const state = contexts[kind];
    if (state.status !== 'error' && state.status !== 'forbidden') return null;
    return (
      <ContextFailureCard
        title={title}
        description={description}
        failure={state.error}
        status={state.status}
        retryLabel={retryLabel}
        onRetry={onRetry}
      />
    );
  }

  function contextEmpty(kind: ContextKind, title: string, description: string, hint?: string) {
    if (contexts[kind].status !== 'empty') return null;
    return <ContextEmptyCard title={title} description={description} hint={hint} />;
  }

  function retryArtifactSet() {
    const current = () => viewIdentityRef.current === viewIdentity;
    if (review)
      void loadArtifactSetContext(review, current).then((set) => {
        if (set?.prototype !== undefined && current())
          return loadPrdContext(
            review,
            requirement?.id ?? review.requirement?.id ?? null,
            current,
            set.prototype,
          );
      });
  }

  function retryRepositories() {
    if (review) void loadRepositoryContext(review);
  }

  function retryRequirement() {
    if (review)
      void loadRequirementContext(
        review,
        () => viewIdentityRef.current === viewIdentity,
        artifactSet?.prototype,
      );
  }

  function retryPrd() {
    if (artifactSet?.prototype !== undefined) {
      retryArtifactSet();
      return;
    }
    if (review)
      void loadPrdContext(
        review,
        requirement?.id ?? review.requirement?.id ?? null,
        () => viewIdentityRef.current === viewIdentity,
      );
  }

  const nextStepBlockedByComment =
    (decision === 'CHANGES_REQUESTED' || decision === 'REJECT') && !comment.trim();
  const nextStepBlockedByEvidence =
    decision === 'APPROVE' && requiresEvidenceAck && !evidenceAcknowledged;
  const nextStepBlockedByEvidenceLoad = decision === 'APPROVE' && evidenceLoadBlocked;
  const nextStepBlockedByEvidenceLoading =
    decision === 'APPROVE' && reviewRequiresCompleteEvidence(review.kind) && criticalLoading;
  const nextStepBlockedByCodeReview = decision === 'APPROVE' && codeReviewMissing;
  const nextStepBlockedByPrototype =
    decision === 'APPROVE' &&
    Boolean(
      prototypeUnavailable ||
      (prototype &&
        (contexts.prd.status !== 'loaded' || acceptancePrdRevisionId !== prototype.prdRevisionId)),
    );

  function startDecision(slot: ReviewSlot) {
    setActiveSlot(slot);
    setDecision('APPROVE');
    setComment('');
    setEvidenceAcknowledged(false);
  }

  /** 决定表单：桌面侧栏与抽屉 sticky 底栏共用，避免两套提交逻辑。 */
  function renderDecisionForm() {
    return (
      <>
        <div className="form-grid">
          <div className="field">
            <span>决定</span>
            <select
              aria-label="评审决定"
              value={decision}
              onChange={(event) => setDecision(event.target.value as DecisionValue)}
            >
              <option value="APPROVE">批准</option>
              <option value="CHANGES_REQUESTED">要求修改</option>
              <option value="REJECT">驳回</option>
            </select>
          </div>
          <div className="field">
            <span>
              说明
              {decision === 'CHANGES_REQUESTED' || decision === 'REJECT' ? '（必填）' : ''}
            </span>
            <textarea
              aria-label="评审说明"
              rows={3}
              value={comment}
              onChange={(event) => setComment(event.target.value)}
            />
          </div>
        </div>
        {requiresEvidenceAck && (
          <div className="review-evidence-ack">
            <p className="review-warning">
              证据不完整：{evidenceIssues.join('；')}。批准前必须明确确认你已知晓。
            </p>
            <label className="review-evidence-ack-label">
              <input
                type="checkbox"
                checked={evidenceAcknowledged}
                onChange={(event) => setEvidenceAcknowledged(event.target.checked)}
              />
              我已知晓证据不完整，仍继续批准
            </label>
          </div>
        )}
        <div className="next-step-actions">
          <button
            className="primary"
            disabled={
              nextStepBlockedByComment ||
              nextStepBlockedByEvidence ||
              nextStepBlockedByEvidenceLoad ||
              nextStepBlockedByEvidenceLoading ||
              nextStepBlockedByCodeReview ||
              nextStepBlockedByPrototype
            }
            aria-describedby={
              nextStepBlockedByComment ||
              nextStepBlockedByEvidence ||
              nextStepBlockedByEvidenceLoad ||
              nextStepBlockedByEvidenceLoading ||
              nextStepBlockedByCodeReview ||
              nextStepBlockedByPrototype
                ? 'review-next-step-blocked'
                : undefined
            }
            onClick={() =>
              setPending({
                viewIdentity,
                reviewId: review!.id,
                version: review!.version,
                subjectDigest: review!.subjectDigest,
                slot: activeSlot!,
                decision,
                comment,
              })
            }
          >
            下一步：预览并验证
            <ArrowRight size={14} />
          </button>
        </div>
        {(nextStepBlockedByComment ||
          nextStepBlockedByEvidence ||
          nextStepBlockedByEvidenceLoad ||
          nextStepBlockedByEvidenceLoading ||
          nextStepBlockedByCodeReview ||
          nextStepBlockedByPrototype) && (
          <p className="task-row-meta" id="review-next-step-blocked">
            {nextStepBlockedByPrototype
              ? '原型归档无权读取、无法核对或已经失效，不能批准。'
              : nextStepBlockedByCodeReview
                ? '代码评审证据缺失：批准会被服务端拒绝，请改为“要求修改”，或先补充代码评审证据。'
                : nextStepBlockedByEvidenceLoad
                  ? '完整正文尚未加载：请先加载完整正文或重试；加载成功前不能批准。'
                  : nextStepBlockedByEvidenceLoading
                    ? '正在读取证据完整性，请稍候再进入确认。'
                    : nextStepBlockedByEvidence
                      ? '证据不完整：请先勾选“我已知晓证据不完整，仍继续批准”。'
                      : '要求修改或驳回时必须填写说明。'}
          </p>
        )}
      </>
    );
  }

  return (
    <section>
      {!embedded && (
        <header className="req-head">
          <div className="req-head-main">
            <div className="req-head-title">
              <span className="req-code">{labelFor(REVIEW_KIND_LABELS, review.kind)}</span>
              <h2>{subjectLabel}</h2>
              <span className="status-tag">{labelFor(REVIEW_STATUS_LABELS, review.status)}</span>
              <span className="status-tag">v{review.version}</span>
            </div>
            <div className="req-head-meta">
              {requirementLabel && `${requirementLabel} · `}
              <FullValueDisclosure
                label="摘要"
                value={review.subjectDigest}
                preview={shortDigest(review.subjectDigest)}
              />
            </div>
          </div>
          <div className="page-actions">
            <button className="ghost" onClick={() => navigate('/reviews')}>
              <ArrowLeft size={14} />
              返回评审
            </button>
          </div>
        </header>
      )}

      <div className={`req-layout${embedded ? ' is-embedded' : ''}`}>
        <div className="req-main">
          <div
            className={`detail-card review-evidence-status${evidenceIncomplete || codeReviewMissing ? ' is-warning' : ''}`}
            role="status"
            aria-label="评审依据概览"
          >
            <div className="detail-card-head">
              <h3>评审依据概览</h3>
              <span
                className={
                  criticalLoading || evidenceAbsent
                    ? 'task-row-meta'
                    : evidenceIncomplete || codeReviewMissing
                      ? 'cell-danger'
                      : 'task-signed'
                }
              >
                {criticalLoading
                  ? '读取中'
                  : codeReviewMissing
                    ? '缺少代码评审证据'
                    : evidenceIncomplete
                      ? '不完整'
                      : evidenceAbsent
                        ? '无证据'
                        : '关键资料已读全'}
              </span>
            </div>
            <dl className="detail-list">
              <div>
                <dt>资料读取</dt>
                <dd>
                  {criticalLoading
                    ? '关键上下文正在读取。'
                    : evidenceIncomplete
                      ? `仍有读取缺口：${evidenceIssues.join('；')}。`
                      : evidenceAbsent
                        ? '没有附带正文或工件。'
                        : '关键资料已读全；报告结论和版本关系分别核对。'}
                </dd>
              </div>
              <div>
                <dt>验收报告</dt>
                <dd>{acceptanceText}</dd>
              </div>
              <div>
                <dt>版本关系</dt>
                <dd>{basisText}</dd>
              </div>
              <div>
                <dt>代码评审</dt>
                <dd>{codeReviewText}</dd>
              </div>
              <div>
                <dt>正式决定</dt>
                <dd>{formalDecisionText}</dd>
              </div>
              <div>
                <dt>评审问题</dt>
                <dd>{discussionText}</dd>
              </div>
            </dl>
            {criticalLoading ? (
              <p className="task-row-meta">
                正在读取交付物与需求上下文，读取完成后才能判断证据是否完整。
              </p>
            ) : (
              <>
                {codeReviewMissing && (
                  <>
                    <p className="review-warning">
                      代码评审证据缺失：该代码交付尚未获得有效的人类代码评审，服务端会以
                      CODE_REVIEW_EVIDENCE_MISSING 拒绝批准。
                    </p>
                    <p className="task-row-meta">
                      请先要求交付方补充代码评审证据，或改为“要求修改”。
                      <a href="#review-code-evidence">查看代码评审证据</a>
                    </p>
                  </>
                )}
                {evidenceIncomplete ? (
                  <>
                    <p className="review-warning">证据不完整：{evidenceIssues.join('；')}。</p>
                    {unresolvedTruncatedArtifacts.length > 0 && (
                      <p className="task-row-meta">
                        有工件正文超过 4 KiB
                        预览范围；请先加载完整正文或对照原工件核对全文，未完成前不能把预览当成完整证据。
                      </p>
                    )}
                    {evidenceLoadBlocked && (
                      <p className="review-warning">
                        完整正文尚未加载，批准入口保持阻止；请加载成功或重试，不能用预览替代完整证据。
                      </p>
                    )}
                    {criticalFailures.length > 0 && (
                      <p className="task-row-meta">
                        建议先重试读取失败的关键上下文；在无法确认证据完整性前，建议暂缓作出批准决定。
                      </p>
                    )}
                    {requiresEvidenceAck && (
                      <p className="task-row-meta">
                        批准前必须勾选“我已知晓证据不完整，仍继续批准”。
                      </p>
                    )}
                  </>
                ) : evidenceAbsent ? (
                  <p className="task-row-meta">
                    该评审没有附带正文或工件证据；决定仅依据评审对象本身，请自行确认依据是否充分。
                  </p>
                ) : (
                  !codeReviewMissing && (
                    <p className="task-row-meta">
                      资料读取完成：关键上下文均已成功读取；被截断的预览已按需加载完整正文。验收结论请对照验收报告。
                    </p>
                  )
                )}
              </>
            )}
          </div>

          {(review.kind === 'TASK_ACCEPTANCE' || review.kind === 'RELEASE_ACCEPTANCE') &&
            review.taskId &&
            review.artifactSetId && (
              <ReviewRework
                key={`${user?.id}:${review.id}:${review.subjectDigest}`}
                reviewId={review.id}
                projectId={review.projectId}
                subjectDigest={review.subjectDigest}
                refreshKey={currentDiscussionSummary?.refreshKey ?? 0}
              />
            )}
          <ReviewDiscussions
            key={`${user?.id}:${review.id}`}
            reviewId={review.id}
            scopeKey={evidenceScopeKey}
            onSummaryChange={setDiscussionSummary}
          />

          {revision && content && (
            <div className="detail-card">
              <div className="detail-card-head">
                <h3>
                  正文<small>v{revision.seq}</small>
                </h3>
                <FullValueDisclosure
                  label="sha256"
                  value={content.sha256}
                  preview={shortDigest(content.sha256)}
                />
              </div>
              <pre className="paper-content">{content.text}</pre>
              {publishedText !== null && (
                <div style={{ marginTop: 14 }}>
                  <h3 style={{ marginBottom: 8 }}>与已发布版本的差异</h3>
                  <DiffViewer
                    oldText={publishedText}
                    newText={content.text}
                    baseLabel="已发布版本"
                    currentLabel={`修订 v${revision.seq}`}
                  />
                </div>
              )}
            </div>
          )}

          {revision && revision.acceptance && revision.acceptance.length > 0 && (
            <div className="detail-card">
              <h3>验收标准</h3>
              <ul className="detail-list">
                {revision.acceptance.map((item) => (
                  <li key={item.key}>
                    {item.text} <span className="task-row-meta">（{item.verification}）</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {(isTaskEvidence || (!revision && !review.documentRevisionId)) && (
            <>
              {contextLoading('artifactSet', '交付物上下文')}
              {contextFailure(
                'artifactSet',
                '无法读取交付物上下文',
                '交付物证据没有读取成功，无法确认工件正文、校验结果与代码引用；这是读取失败，不是没有交付物。',
                '重试读取交付物',
                retryArtifactSet,
              )}
              {contextEmpty(
                'artifactSet',
                '该评审没有关联交付物',
                '评审请求没有关联工件集，因此没有工件正文、校验或代码引用证据。',
                '决定将只依据评审对象本身；如果预期应有交付物，请让交付方重新提交。',
              )}
              {contexts.artifactSet.status === 'loaded' && artifactSet && (
                <div className="detail-card">
                  <div className="detail-card-head">
                    <h3>
                      交付物<small>{artifactSet.artifacts.length}</small>
                    </h3>
                    <FullValueDisclosure
                      label="manifest"
                      value={artifactSet.manifestDigest}
                      preview={shortDigest(artifactSet.manifestDigest)}
                    />
                  </div>
                  <div className="artifact-group">
                    {artifactSet.artifacts.map((artifact) => {
                      if (artifact.mediaType === PROTOTYPE_MEDIA_TYPE)
                        return (
                          <section
                            key={artifact.id}
                            className="task-row review-artifact-row"
                            aria-label="原型验收归档"
                          >
                            <div className="task-row-main">
                              <strong>原型验收归档</strong>
                              {prototype?.artifactId === artifact.id ? (
                                <>
                                  <p>
                                    {prototype.applicability === 'CURRENT'
                                      ? '当前交付：服务端已核对结构、摘要及已发布 PRD 绑定。'
                                      : '历史交付：结构和摘要可核对，不适用于当前任务或 PRD。'}
                                  </p>
                                  <p className="task-row-meta">
                                    只验证字节与绑定，未运行页面；产品与 QA 按下方槽位分别决定。
                                  </p>
                                  <FullValueDisclosure
                                    label="PRD 修订"
                                    value={prototype.prdRevisionId}
                                    preview={prototype.prdRevisionId}
                                  />
                                  <FullValueDisclosure
                                    label="PRD SHA-256"
                                    value={prototype.prdSha256}
                                    preview={shortDigest(prototype.prdSha256)}
                                  />
                                  <FullValueDisclosure
                                    label="原型 SHA-256"
                                    value={prototype.prototypeSha256}
                                    preview={shortDigest(prototype.prototypeSha256)}
                                  />
                                  <p>
                                    <button
                                      type="button"
                                      className="ghost"
                                      onClick={() => void downloadPrototype(artifact)}
                                    >
                                      下载原型 HTML
                                    </button>
                                  </p>
                                </>
                              ) : (
                                <p>原型绑定无法核对或没有基线读取权限。</p>
                              )}
                            </div>
                          </section>
                        );
                      const repository = repositoryOf(artifact);
                      const passedChecks = artifact.checks.filter((check) => check.passed).length;
                      const repoUrl =
                        repository?.adapter === 'github' && repository.owner && repository.name
                          ? `https://github.com/${repository.owner}/${repository.name}`
                          : null;
                      const commitUrl =
                        repoUrl && artifact.commitSha
                          ? `${repoUrl}/commit/${artifact.commitSha}`
                          : null;
                      const preview = artifact.contentPreview ?? null;
                      const fullContent = artifactContents[artifact.id];
                      const truncationReasonId = `artifact-truncation-${artifact.id}`;
                      return (
                        <div className="task-row review-artifact-row" key={artifact.id}>
                          <div className="task-row-main">
                            <div className="task-row-top">
                              <strong>{labelFor(ARTIFACT_KIND_LABELS, artifact.kind)}</strong>
                              <span className="status-tag">
                                {labelFor(ARTIFACT_STORAGE_LABELS, artifact.storage)}
                              </span>
                              <span className="status-tag">{artifact.mediaType}</span>
                              <span className="task-row-meta">
                                {formatBytes(artifact.byteLength)}
                              </span>
                            </div>
                            {artifact.summary && (
                              <div className="review-artifact-summary">{artifact.summary}</div>
                            )}
                            {artifact.storage === 'GIT_REF' && artifact.byteLength === 0 && (
                              <div className="task-row-meta">
                                代码引用不保存文件字节，需按提交与路径核对变更。
                              </div>
                            )}
                            {repository && (
                              <div className="task-row-meta">
                                仓库{' '}
                                {repoUrl ? (
                                  <a href={repoUrl} target="_blank" rel="noreferrer">
                                    {repository.owner}/{repository.name}
                                  </a>
                                ) : (
                                  `${repository.owner}/${repository.name}`
                                )}
                              </div>
                            )}
                            <div className="task-row-meta cell-mono">
                              <FullValueDisclosure
                                label="sha256"
                                value={artifact.sha256}
                                preview={shortDigest(artifact.sha256)}
                              />
                              {artifact.commitSha && (
                                <>
                                  {' '}
                                  ·{' '}
                                  {commitUrl ? (
                                    <a href={commitUrl} target="_blank" rel="noreferrer">
                                      commit {artifact.commitSha.slice(0, 8)}
                                    </a>
                                  ) : (
                                    `commit ${artifact.commitSha.slice(0, 8)}`
                                  )}
                                  {' · '}
                                  <FullValueDisclosure
                                    label="完整 commit"
                                    value={artifact.commitSha}
                                    preview={artifact.commitSha.slice(0, 8)}
                                  />
                                </>
                              )}
                              {artifact.repoPath && ` · ${artifact.repoPath}`}
                            </div>
                            {preview && (
                              <>
                                <pre className="paper-content artifact-preview">{preview.text}</pre>
                                <div className="task-row-meta">
                                  预览 {preview.text.length} 字符 · 工件{' '}
                                  {formatBytes(artifact.byteLength)}
                                  {preview.truncated ? ' · 正文预览已截断' : ' · 预览未截断'}
                                </div>
                                {preview.truncated && (
                                  <div
                                    className="review-warning"
                                    id={truncationReasonId}
                                    title="正文预览已截断：需要读取完整正文后才能作为完整证据"
                                  >
                                    <p>
                                      <strong>正文预览已截断。</strong>
                                      服务端预览上限为 4
                                      KiB；请加载完整正文或核对原工件后再作出需要完整证据的决定。
                                    </p>
                                    {commitUrl && (
                                      <p>
                                        <a href={commitUrl} target="_blank" rel="noreferrer">
                                          打开原工件
                                        </a>
                                        （GitHub 提交{' '}
                                        {artifact.commitSha ? artifact.commitSha.slice(0, 8) : ''}
                                        ）可在仓库中查看完整内容。
                                      </p>
                                    )}
                                    {!commitUrl && (
                                      <p>
                                        无可用原工件链接：该工件没有关联可访问的 GitHub
                                        仓库或提交记录，可加载完整正文或下载证据核对全文。
                                      </p>
                                    )}
                                    {fullContent?.status === 'loading' && (
                                      <p className="task-row-meta">正在读取完整正文…</p>
                                    )}
                                    {fullContent?.status === 'error' && (
                                      <div className="review-warning">
                                        <p>完整正文加载失败：{fullContent.error}</p>
                                        <button
                                          type="button"
                                          className="ghost"
                                          onClick={() => void loadFullArtifact(artifact)}
                                        >
                                          重试加载完整正文
                                        </button>
                                      </div>
                                    )}
                                    {fullContent?.status === 'loaded' && fullContent.data && (
                                      <div>
                                        <p className="task-row-meta">
                                          已加载完整正文 ·{' '}
                                          {formatBytes(fullContent.data.byteLength)} ·{' '}
                                          {fullContent.data.mediaType}
                                        </p>
                                        {fullContent.data.text !== null ? (
                                          <pre className="paper-content artifact-preview">
                                            {fullContent.data.text}
                                          </pre>
                                        ) : (
                                          <p className="task-row-meta">
                                            完整证据为非文本内容，已保存真实 MIME
                                            与完整字节，请下载查看。
                                          </p>
                                        )}
                                        <p>
                                          <button
                                            type="button"
                                            className="ghost"
                                            onClick={() => void openArtifact(artifact)}
                                          >
                                            在新标签打开完整正文
                                          </button>
                                          <button
                                            type="button"
                                            className="ghost"
                                            onClick={() => void downloadArtifact(artifact)}
                                          >
                                            下载证据
                                          </button>
                                        </p>
                                      </div>
                                    )}
                                    {(!fullContent || fullContent.status === 'idle') && (
                                      <p>
                                        <button
                                          type="button"
                                          className="ghost"
                                          onClick={() => void loadFullArtifact(artifact)}
                                        >
                                          加载完整正文
                                        </button>
                                        <button
                                          type="button"
                                          className="ghost"
                                          onClick={() => void downloadArtifact(artifact)}
                                        >
                                          下载证据
                                        </button>
                                      </p>
                                    )}
                                  </div>
                                )}
                              </>
                            )}
                            <div className="review-checks">
                              <strong>
                                校验 {passedChecks}/{artifact.checks.length}
                              </strong>
                              {artifact.checks.length === 0 ? (
                                <span className="task-row-meta">无校验项</span>
                              ) : (
                                artifact.checks.map((check) => (
                                  <span
                                    key={check.code}
                                    className={check.passed ? 'task-signed' : 'cell-danger'}
                                  >
                                    {check.passed ? '✓' : '✗'} {check.code}
                                    {check.message ? `：${check.message}` : ''}
                                    {check.source === 'EXTERNAL_REFERENCE' && check.evidence ? (
                                      <>
                                        {' · '}
                                        <a
                                          href={
                                            check.evidence.url.startsWith('https://')
                                              ? check.evidence.url
                                              : undefined
                                          }
                                          target="_blank"
                                          rel="noreferrer"
                                        >
                                          {check.evidence.provider} 引用（未核验）
                                        </a>
                                      </>
                                    ) : (
                                      ' · Agent 自述'
                                    )}
                                  </span>
                                ))
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </>
          )}

          {artifactSet && review.artifactSetId && (
            <VerificationEvidencePanel
              projectId={review.projectId}
              artifactSetId={review.artifactSetId}
              taskHref={
                (requirement?.code ?? review.requirement?.code) && review.taskId
                  ? '/requirements/' +
                    encodeURIComponent((requirement?.code ?? review.requirement?.code)!) +
                    '?tab=tasks&taskId=' +
                    encodeURIComponent(review.taskId)
                  : undefined
              }
            />
          )}

          {artifactSet?.codeReview?.required && (
            <div
              id="review-code-evidence"
              className={`detail-card review-code-evidence${artifactSet.codeReview.acceptable ? '' : ' is-warning'}`}
            >
              <div className="detail-card-head">
                <h3>代码评审证据</h3>
                <span className={artifactSet.codeReview.acceptable ? 'task-signed' : 'cell-danger'}>
                  {artifactSet.codeReview.acceptable ? '已满足' : '缺少有效证据'}
                </span>
              </div>
              <CodeEvidenceStatus
                diagnostics={artifactSet.codeReview.diagnostics}
                taskHref={
                  (requirement?.code ?? review.requirement?.code) && review.taskId
                    ? '/requirements/' +
                      encodeURIComponent((requirement?.code ?? review.requirement?.code)!) +
                      '?tab=tasks&taskId=' +
                      encodeURIComponent(review.taskId)
                    : undefined
                }
              />
              {artifactSet.codeReview.acceptable ? (
                <div className="evidence-list">
                  {artifactSet.codeReview.evidence.map((item) => (
                    <div className="evidence-card" key={item.id}>
                      <div className="evidence-head">
                        <strong>{item.changeRequestId}</strong>
                        <span className="status-tag">{item.state}</span>
                      </div>
                      <div className="evidence-meta">
                        评审人 {item.reviewerExternalId} · {item.reviewerKind} · 提交人{' '}
                        {item.authorExternalId}
                      </div>
                      <div className="evidence-meta cell-mono">
                        <FullValueDisclosure
                          label="head"
                          value={item.headSha}
                          preview={shortDigest(item.headSha)}
                        />
                        {' · '}
                        {item.commitSha ? (
                          <FullValueDisclosure
                            label="commit"
                            value={item.commitSha}
                            preview={shortDigest(item.commitSha)}
                          />
                        ) : (
                          'commit —'
                        )}
                      </div>
                      {item.submittedAt && (
                        <div className="evidence-meta">{shortDate(item.submittedAt)}</div>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="review-warning">
                  该代码交付尚未获得有效的人类代码评审；批准会被服务端以
                  CODE_REVIEW_EVIDENCE_MISSING 拒绝。
                </p>
              )}
            </div>
          )}

          {(isTaskEvidence ||
            Boolean(review.requirement) ||
            Boolean(requirement) ||
            contexts.requirement.status === 'empty') && (
            <>
              {contextLoading('requirement', '需求上下文')}
              {contextFailure(
                'requirement',
                '无法读取需求上下文',
                '需求信息没有读取成功，评审对象与验收范围可能不完整；这是读取失败，不是没有关联需求。',
                '重试读取需求',
                retryRequirement,
              )}
              {contextEmpty(
                'requirement',
                '暂无关联需求',
                '这条评审没有关联需求，因此无法展示需求编号、标题与阶段。',
                '你可以直接依据评审对象与证据作出决定。',
              )}
              {contexts.requirement.status === 'loaded' && requirement && (
                <div className="detail-card review-context-card">
                  <div className="detail-card-head">
                    <h3>需求上下文</h3>
                    <button
                      className="ghost"
                      onClick={() => navigate(`/requirements/${requirement.code}`)}
                    >
                      打开需求
                    </button>
                  </div>
                  <div className="review-context-title">
                    <strong>
                      {requirement.code} · {requirement.title}
                    </strong>
                    <span className="status-tag">{labelFor(PHASE_LABELS, requirement.phase)}</span>
                  </div>
                  {requirement.description && (
                    <p className="review-context-description">{requirement.description}</p>
                  )}
                </div>
              )}
              {contexts.requirement.status === 'loaded' && !requirement && review.requirement && (
                <div className="detail-card review-context-card">
                  <div className="detail-card-head">
                    <h3>需求上下文</h3>
                    <button
                      className="ghost"
                      onClick={() => navigate(`/requirements/${review.requirement!.code}`)}
                    >
                      打开需求
                    </button>
                  </div>
                  <div className="review-context-title">
                    <strong>
                      {review.requirement.code} · {review.requirement.title}
                    </strong>
                  </div>
                </div>
              )}
            </>
          )}

          {isTaskEvidence && (
            <>
              {contextLoading('prd', 'PRD 上下文')}
              {contextFailure(
                'prd',
                '无法读取 PRD 上下文',
                'PRD 验收标准没有读取成功，批准前请确认验收范围；这是读取失败，不是没有绑定 PRD。',
                '重试读取 PRD',
                retryPrd,
              )}
              {contextEmpty(
                'prd',
                '该需求没有绑定 PRD 文档',
                '没有找到与该需求关联的 PRD，因此没有可对照的已发布验收标准。',
                '不影响作出决定，但请自行确认证据足以覆盖验收范围。',
              )}
              {contexts.prd.status === 'loaded' && acceptance.length > 0 && (
                <div className="detail-card">
                  <div className="detail-card-head">
                    <h3>
                      验收标准<small>{prototype ? '原型绑定的 PRD' : '已发布 PRD'}</small>
                    </h3>
                  </div>
                  <AcceptanceEvidenceMatrix
                    key={`${review.id}:${artifactSet?.id ?? 'unavailable'}`}
                    acceptance={acceptance}
                    requirementId={requirement?.id ?? review.requirement?.id ?? null}
                    prdRevisionId={acceptancePrdRevisionId}
                    artifactSet={artifactSet}
                    scopeKey={evidenceScopeKey}
                    onSummaryChange={setAcceptanceSummary}
                  />
                </div>
              )}
              {contexts.prd.status === 'loaded' && acceptance.length === 0 && (
                <ContextEmptyCard
                  title="PRD 没有可对照的验收标准"
                  description="该需求已绑定 PRD，但已发布版本没有提取到验收标准。"
                  hint="不影响作出决定，请自行确认验收范围与证据是否充分。"
                />
              )}
            </>
          )}

          {isTaskEvidence && (
            <>
              {contextLoading('repositories', '仓库上下文')}
              {contextFailure(
                'repositories',
                '无法读取仓库上下文',
                '无法确认代码引用对应的仓库与提交链接；这是读取失败，不是没有仓库。',
                '重试读取仓库',
                retryRepositories,
              )}
              {contextEmpty(
                'repositories',
                '暂无已登记的代码仓库',
                '项目还没有登记代码仓库，因此工件没有可跳转的 GitHub 原工件链接。',
                '如果代码交付应关联仓库，请项目管理员先登记仓库。',
              )}
              {contexts.repositories.status === 'loaded' && (
                <div className="detail-card">
                  <div className="detail-card-head">
                    <h3>
                      仓库上下文<small>{repositories.length}</small>
                    </h3>
                  </div>
                  <ul className="detail-list">
                    {repositories.map((repository) => (
                      <li key={repository.id}>
                        {repository.owner}/{repository.name}{' '}
                        <span className="task-row-meta">
                          （{repository.adapter} · 默认分支 {repository.defaultBranch ?? '未设置'}）
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          )}

          <div className="detail-card">
            <div className="detail-card-head">
              <h3>
                决定历史<small>{review.decisions.length}</small>
              </h3>
            </div>
            {review.decisions.length === 0 ? (
              <p className="detail-empty">还没有决定。</p>
            ) : (
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>决定</th>
                      <th>决定人</th>
                      <th>说明</th>
                      <th>时间</th>
                    </tr>
                  </thead>
                  <tbody>
                    {review.decisions.map((item) => (
                      <tr key={item.id}>
                        <td>
                          <span className="status-tag">
                            {labelFor(DECISION_LABELS, item.decision)}
                          </span>
                        </td>
                        <td>{item.actor?.email ?? '—'}</td>
                        <td>{item.comment || '—'}</td>
                        <td>{shortDate(item.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>

        <aside className="req-side">
          {receipt && (
            <div className="detail-card next-step">
              <strong>
                <Check size={14} /> {labelFor(DECISION_LABELS, receipt.decision)} ·{' '}
                {receipt.slotKey}
              </strong>
              <p>
                v{receipt.version} · {receipt.at} · {receipt.actor}
                <br />
                <FullValueDisclosure
                  label="对象摘要"
                  value={receipt.subjectDigest}
                  preview={shortDigest(receipt.subjectDigest)}
                />
              </p>
              <div className="next-step-actions">
                <button className="ghost" onClick={() => void copyReceipt()}>
                  {copied ? '已复制' : '复制审计行'}
                </button>
                <button className="primary" onClick={() => navigate('/')}>
                  回工作台
                </button>
              </div>
            </div>
          )}

          <div className="detail-card">
            <h3>审批槽位</h3>
            {review.slots.length === 0 ? (
              <p className="detail-empty">该评审没有槽位。</p>
            ) : (
              <div className="task-groups">
                {review.slots.map((slot) => {
                  const decided = review.decisions.find((item) => item.approvalSlotId === slot.id);
                  return (
                    <div className="task-row" key={slot.id}>
                      <div className="task-row-main">
                        <div className="task-row-top">
                          <strong>{slot.slotKey}</strong>
                          {decided ? (
                            <span className="status-tag">
                              {labelFor(DECISION_LABELS, decided.decision)}
                            </span>
                          ) : slot.viewerCanDecide ? (
                            <span className="status-tag">待你决定</span>
                          ) : (
                            <span className="status-tag">等待审批人</span>
                          )}
                        </div>
                        <div className="task-row-meta">
                          {slot.requiredRoleId ? '按角色指派' : '按个人指派'}
                        </div>
                      </div>
                      {!decided && open && slot.viewerCanDecide && (
                        <button className="primary" onClick={() => startDecision(slot)}>
                          作出决定
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {!embedded && open && activeSlot && (
            <div className="detail-card">
              <h3>作出决定 · {activeSlot.slotKey}</h3>
              {renderDecisionForm()}
            </div>
          )}

          {open && actionableSlots.length === 0 && (
            <div className="detail-card detail-empty">没有轮到你处理的槽位；等待指定审批人。</div>
          )}

          {!open && <div className="detail-card detail-empty">该评审已结束，只读。</div>}

          {task && (
            <div className="detail-card">
              <h3>任务上下文</h3>
              <ul className="detail-list">
                <li>
                  步骤：
                  {taskStepDisplayName?.trim() ||
                    labelFor(STEP_LABELS, taskStepKey || task.stepKey)}
                </li>
                {review?.role && (
                  <li>
                    角色：{review.role.title}（{review.role.key}）
                  </li>
                )}
                <li title={task.responsibleUserId}>
                  责任人：
                  {task.responsibleUserId.includes('@')
                    ? task.responsibleUserId
                    : `${task.responsibleUserId.slice(0, 8)}…（用户 ID 前 8 位）`}
                </li>
                <li>状态：{labelFor(EXECUTION_STATUS_LABELS, task.executionStatus)}</li>
                <li>
                  版本：v{task.version} · 代次 {task.generation}
                </li>
              </ul>
            </div>
          )}
        </aside>
      </div>

      {embedded && open && (
        <div className="decision-sticky-footer" aria-label="作出决定">
          {activeSlot ? (
            <>
              <div className="decision-sticky-head">
                <strong>作出决定 · {activeSlot.slotKey}</strong>
                <span className="task-row-meta">
                  {codeReviewMissing ? '代码评审证据缺失，批准不可用' : `评审 v${review.version}`}
                </span>
                <button type="button" className="ghost" onClick={() => setActiveSlot(null)}>
                  收起
                </button>
              </div>
              {renderDecisionForm()}
            </>
          ) : actionableSlots.length > 0 ? (
            <div className="decision-sticky-collapsed">
              <span className="task-row-meta">证据与验收标准在上方；确认后在此作出决定。</span>
              <button
                type="button"
                className="primary"
                onClick={() => startDecision(actionableSlots[0])}
              >
                作出决定 · {actionableSlots[0].slotKey}
              </button>
            </div>
          ) : null}
        </div>
      )}

      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}

      <ConfirmationPrompt
        open={Boolean(currentPending)}
        title="确认评审决定"
        description={
          currentPending ? `槽位 ${currentPending.slot.slotKey} · 评审 v${review.version}` : ''
        }
        summary={currentPending ? decisionSummaryFor(currentPending) : undefined}
        binding={
          currentPending
            ? {
                action: 'REVIEW_DECIDE',
                projectId: review.projectId,
                targetType: 'REVIEW_REQUEST',
                targetId: review.id,
                expectedVersion: review.version,
                roleSlot: currentPending.slot.requiredRoleId
                  ? {
                      roleId: currentPending.slot.requiredRoleId,
                      approvalSlotId: currentPending.slot.id,
                    }
                  : null,
                payload: {
                  slotId: currentPending.slot.id,
                  decision: currentPending.decision,
                  subjectDigest: review.subjectDigest,
                  comment: currentPending.comment.trim() || null,
                },
              }
            : null
        }
        submitLabel="提交决定"
        onClose={() => setPending(null)}
        onConfirmed={submitDecision}
      />
    </section>
  );
}
