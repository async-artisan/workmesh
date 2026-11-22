import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowRight, RefreshCw } from 'lucide-react';
import type { WorkbenchTaskFollowup } from '@workmesh/shared';
import { formatApiError } from '../api/client';
import {
  activityApi,
  changeApi,
  type ActivityItem,
  type WorkbenchChangeItem,
  type WorkbenchReadyTaskItem,
  type WorkbenchReviewItem,
  type WorkbenchSnapshot,
} from '../api/resources';
import { DependencyImpactHint } from '../components/DependencyImpactHint';
import type { BatchReviewTarget } from '../components/BatchReviewApprove';
import type { BatchChangeTarget } from '../components/BatchChangeAcknowledge';
import {
  DeferredBatchChangeAcknowledge,
  DeferredBatchReviewApprove,
  DeferredChangeDrawer,
} from '../components/WorkbenchDialogs';
import { EmptyState } from '../components/EmptyState';
import { ErrorState } from '../components/ErrorState';
import { ReviewDecisionDrawer } from '../components/ReviewDecisionDrawer';
import { StaleDataBanner, formatUpdatedAtClock } from '../components/StaleDataBanner';
import { InlineLoading } from '../components/Skeleton';
import { useProjectContext } from '../hooks/useProjectContext';
import { ACTION_LABELS, STEP_LABELS, REVIEW_STATUS_LABELS, labelFor } from '../lib/labels';
import { getWorkbenchSnapshot } from '../lib/workbenchSnapshot';
import { changeFieldLabel } from '../lib/changeDisplay';
import {
  currentWorkbenchAttention,
  WORKBENCH_REASON_LABELS,
  workbenchCoverageStatus,
  workbenchReviewMatchesReason,
  workbenchStreamDescription,
  workbenchStreamPath,
  type WorkbenchReasonFilter,
} from '../lib/workbenchAttention';
import { useProjectStore } from '../store/project';
import '../styles/workbench-actions.css';
import { canDecideWorkbenchReview, personalWorkbenchTasks } from '../lib/notificationDisplay';

type Tab = (typeof TAB_KEYS)[number];
type SortKey = 'oldest' | 'newest' | 'project' | 'type' | 'impact';

/**
 * 工作台数据状态机：
 * - loading：请求进行中（首次加载时没有可展示数据，只显示骨架屏）；
 * - ready：本次请求成功，updatedAt 是真实同步时间；
 * - stale：本次请求失败但保留上次成功快照，页面仍可用，数据可能过期；
 * - error：请求失败且没有任何可展示快照（首次加载失败）。
 */
type WorkbenchDataState = 'loading' | 'ready' | 'stale' | 'error';

const ROLE_PREF_KEY = 'workmesh.workbench.role';
const FILTER_CHANGED_NOTICE = '筛选已变化，已清除之前的选择。';
const SNAPSHOT_CHANGED_NOTICE = '列表已更新，已移除不再存在的选中项。';

const TAB_KEYS = [
  'all',
  'signOffs',
  'approvals',
  'changes',
  'ready',
  'followups',
  'waiting',
  'team',
] as const;

function isTab(value: string | null): value is Tab {
  return TAB_KEYS.some((key) => key === value);
}

type WorkbenchItem =
  | { type: 'review'; data: WorkbenchReviewItem }
  | { type: 'change'; data: WorkbenchChangeItem }
  | { type: 'ready'; data: WorkbenchReadyTaskItem }
  | { type: 'followup'; data: WorkbenchTaskFollowup };

const TAB_LABELS: Record<Tab, string> = {
  all: '全部',
  signOffs: '待签字',
  approvals: '待审批',
  changes: '待确认变更',
  ready: '待领取',
  followups: '澄清与返修',
  waiting: '我在等',
  team: '团队就绪',
};

function isSignOffKind(kind: string): boolean {
  return kind === 'TASK_ACCEPTANCE' || kind === 'RELEASE_ACCEPTANCE';
}

function itemRoleKeys(item: WorkbenchItem): string[] {
  if (item.type === 'review') return item.data.role ? [item.data.role.key] : [];
  if (item.type === 'ready' || item.type === 'followup')
    return item.data.role ? [item.data.role.key] : [];
  return item.data.pendingRoles.map((role) => role.key);
}

function itemSearchText(item: WorkbenchItem): string {
  const requirement = item.data.requirement;
  const parts = [requirement?.code ?? '', requirement?.title ?? '', item.data.projectName];
  if (item.type === 'review')
    parts.push(
      item.data.subjectLabel,
      item.data.stepDisplayName ?? '',
      item.data.role?.title ?? '',
    );
  if (item.type === 'ready')
    parts.push(
      item.data.stepKey,
      item.data.stepDisplayName ?? '',
      item.data.role?.title ?? '',
      item.data.responsibleUser?.email ?? '',
    );
  if (item.type === 'change') parts.push(item.data.changedFields.join(' '));
  if (item.type === 'followup')
    parts.push(item.data.role.title, item.data.stepKey, followupAction(item.data));
  return parts.join(' ').toLowerCase();
}

function itemRequirementPath(item: WorkbenchItem, tabOverride?: 'trace'): string | null {
  const code = item.data.requirement?.code;
  if (!code) return null;
  const tab =
    tabOverride ??
    (item.type === 'review' ? 'tasks' : item.type === 'change' ? 'changes' : 'overview');
  const task = item.type === 'ready' ? `&taskId=${encodeURIComponent(item.data.taskId)}` : '';
  return `/requirements/${encodeURIComponent(code)}?tab=${tab}${task}&projectId=${encodeURIComponent(item.data.projectId)}`;
}

function itemRank(item: WorkbenchItem): number {
  if (item.type === 'review') return isSignOffKind(item.data.kind) ? 0 : 2;
  if (item.type === 'change') return 1;
  return 3;
}

function followupAction(item: WorkbenchTaskFollowup): string {
  if (item.kind === 'REVIEW_WAIT') return '等评审决定';
  if (item.kind === 'REWORK') return item.actionable ? '处理返修' : '返修 · 等待开工条件';
  if (!item.actionable) return item.deferred ? '等管理员确认延期澄清' : '等管理员答复';
  return item.deferred ? '处理延期澄清' : '答复澄清';
}

function followupPath(item: WorkbenchTaskFollowup): string {
  const project = encodeURIComponent(item.projectId);
  if (item.kind === 'REVIEW_WAIT')
    return `/reviews/${encodeURIComponent(item.targetId)}?projectId=${project}`;
  const focus =
    item.kind === 'CLARIFICATION' ? `&clarificationId=${encodeURIComponent(item.targetId)}` : '';
  return `/requirements/${encodeURIComponent(item.requirement.code)}?projectId=${project}&tab=tasks&taskId=${encodeURIComponent(item.taskId)}${focus}`;
}

function ageLabel(seconds: number | null): string {
  if (seconds === null) return '—';
  if (seconds < 60) return '刚刚';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时`;
  return `${Math.floor(seconds / 86400)} 天`;
}

function requirementLabel(item: {
  requirement: { code: string; title: string } | null;
  subjectLabel?: string;
  stepKey?: string;
  stepDisplayName?: string | null;
}): string {
  if (item.requirement) return `${item.requirement.code} · ${item.requirement.title}`;
  return item.subjectLabel ?? item.stepDisplayName?.trim() ?? item.stepKey ?? '未关联需求';
}

function readyTaskNextAction(task: WorkbenchReadyTaskItem): string {
  const eligibility = task.claimEligibility;
  if (!eligibility) return '领取资格尚未确认，请刷新后查看。';
  if (eligibility.canClaim)
    return '由你的本地 Agent 领取，再获取上下文；必需输入会在获取上下文时检查。';
  switch (eligibility.reason) {
    case 'NOT_RESPONSIBLE':
      return '等待指定负责人领取；如需交接，请联系项目管理员调整责任分配。';
    case 'ROLE_INACTIVE':
      return '你尚未持有此任务的活动角色，请联系项目管理员确认角色分配。';
    case 'CREDENTIAL_ROLE_MISMATCH':
      return '当前 Agent 凭据角色不匹配，请使用此任务对应角色的凭据。';
    case 'SCOPE_DENIED':
      return '当前 Agent 凭据不含领取权限，请重新确认授权范围。';
    case 'PROJECT_ARCHIVED':
      return '项目已归档，当前只可查看。';
  }
}

/**
 * 工作台：跨项目聚合“待签字 / 待审批 / 待确认变更 / 可开工任务”。
 * 只做只读聚合与导航；签字、确认变更仍进入各自页面并走服务端票据。
 */
export function Workbench() {
  const [params, setParams] = useSearchParams();
  const scope = params.get('projectId') ?? params.get('project') ?? '';
  const setScope = (id: string) => {
    if (id) useProjectStore.getState().setProjectId(id);
    setParams((previous) => {
      const next = new URLSearchParams(previous);
      next.delete('project');
      if (id) next.set('projectId', id);
      else next.delete('projectId');
      return next;
    });
  };
  return <WorkbenchScope key={scope} scope={scope} setScope={setScope} />;
}

function WorkbenchScope({ scope, setScope }: { scope: string; setScope: (id: string) => void }) {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const { projects } = useProjectContext();
  const [snapshot, setSnapshot] = useState<WorkbenchSnapshot | null>(null);
  const [dataState, setDataState] = useState<WorkbenchDataState>('loading');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const type = params.get('type');
  const tab = isTab(type) ? type : 'all';
  function setTab(next: Tab) {
    setParams(
      (current) => {
        const value = new URLSearchParams(current);
        if (next === 'all') value.delete('type');
        else value.set('type', next);
        return value;
      },
      { replace: true },
    );
  }
  const [query, setQuery] = useState('');
  const [reasonFilter, setReasonFilter] = useState<WorkbenchReasonFilter>('');
  const [roleFilter, setRoleFilter] = useState(() => {
    if (scope) return '';
    try {
      return localStorage.getItem(ROLE_PREF_KEY) ?? '';
    } catch {
      return '';
    }
  });
  const [sort, setSort] = useState<SortKey>('oldest');
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [reviewTarget, setReviewTarget] = useState<string | null>(null);
  const [changeTarget, setChangeTarget] = useState<WorkbenchChangeItem | null>(null);
  const [changeBusy, setChangeBusy] = useState(false);
  // 单条确认自己的错误：刷新失败等页面级错误不应冒充“这次确认失败”。
  const [changeError, setChangeError] = useState('');
  const [selectedChanges, setSelectedChanges] = useState<Set<string>>(new Set());
  const [selectedReviews, setSelectedReviews] = useState<Set<string>>(new Set());
  const [reviewBatchOpen, setReviewBatchOpen] = useState(false);
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const [activity, setActivity] = useState<ActivityItem[]>([]);
  // 快照 / 选择项的同步镜像：异步回调里读到的必须是最新值，而不是渲染时的闭包。
  const snapshotRef = useRef<WorkbenchSnapshot | null>(null);
  const selectionRef = useRef<Set<string>>(new Set());
  const filterKeyRef = useRef({ tab, query, roleFilter, reasonFilter, scope });
  const loadRequestRef = useRef(0);
  const activeRef = useRef(true);
  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
      loadRequestRef.current += 1;
    };
  }, []);

  function updateSelection(next: Set<string>) {
    selectionRef.current = next;
    setSelectedChanges(next);
  }

  /**
   * 拉取工作台快照。返回是否成功，便于批量流程区分“刷新失败但保留结果”。
   * 失败时不清空旧数据：已有快照进入 stale，只有首次失败才是页面级 error。
   */
  async function load(options: { force?: boolean } = { force: true }): Promise<boolean> {
    const request = ++loadRequestRef.current;
    setLoading(true);
    try {
      const value = await getWorkbenchSnapshot(scope || null, {
        force: options.force ?? true,
      });
      if (!activeRef.current || request !== loadRequestRef.current) return false;
      snapshotRef.current = value;
      setSnapshot(value);
      setUpdatedAt(new Date());
      setDataState('ready');
      setError('');
      // 刷新后旧的选中项可能已被删除或被他人处理：与当前快照求交，避免批量提交到已失效的收件人。
      const alive = new Set(value.changes.map((change) => change.recipientId));
      const disappeared = [...selectionRef.current].filter((id) => !alive.has(id));
      if (disappeared.length > 0) {
        updateSelection(new Set([...selectionRef.current].filter((id) => alive.has(id))));
        setNotice(SNAPSHOT_CHANGED_NOTICE);
      }
      return true;
    } catch (caught) {
      if (!activeRef.current || request !== loadRequestRef.current) return false;
      setError(formatApiError(caught));
      setDataState(snapshotRef.current ? 'stale' : 'error');
      return false;
    } finally {
      if (activeRef.current && request === loadRequestRef.current) setLoading(false);
    }
  }

  useEffect(() => {
    // 项目范围变化后，旧快照属于别的范围，不能再冒充“上次成功数据”继续展示。
    snapshotRef.current = null;
    setSnapshot(null);
    setUpdatedAt(null);
    setDataState('loading');
    // 首次进入允许复用顶部铃铛刚拉取的快照；用户后续刷新/操作会 force 拉新数据。
    void load({ force: false });
    // load 依赖当前 scope；scope 变化本身就是触发条件。
  }, [scope]);

  // tab / 搜索词 / 角色筛选 / 项目范围变化都会让旧选择不再对应同一批可见数据。
  useEffect(() => {
    const previous = filterKeyRef.current;
    if (
      previous.tab === tab &&
      previous.query === query &&
      previous.roleFilter === roleFilter &&
      previous.reasonFilter === reasonFilter &&
      previous.scope === scope
    ) {
      return;
    }
    filterKeyRef.current = { tab, query, roleFilter, reasonFilter, scope };
    if (selectionRef.current.size > 0) {
      updateSelection(new Set());
      setNotice(FILTER_CHANGED_NOTICE);
    }
    setSelectedReviews(new Set());
    // updateSelection / setNotice 是稳定语义的状态写入，不需要作为依赖。
  }, [tab, query, roleFilter, reasonFilter, scope]);

  useEffect(() => {
    try {
      if (roleFilter) localStorage.setItem(ROLE_PREF_KEY, roleFilter);
      else localStorage.removeItem(ROLE_PREF_KEY);
    } catch {
      // 隐私模式下 localStorage 可能不可写，忽略即可。
    }
  }, [roleFilter]);

  useEffect(() => {
    activityApi
      .list(20)
      .then((page) => setActivity(page.items))
      .catch(() => setActivity([]));
  }, []);

  function toggleSelected(recipientId: string) {
    const next = new Set(selectionRef.current);
    if (next.has(recipientId)) next.delete(recipientId);
    else next.add(recipientId);
    updateSelection(next);
  }

  /** 页签键盘操作：左右方向键切换、Home/End 跳首尾（roving tabindex）。 */
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  function onTabKeyDown(event: { key: string; preventDefault: () => void }) {
    const index = TAB_KEYS.indexOf(tab);
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % TAB_KEYS.length;
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + TAB_KEYS.length) % TAB_KEYS.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = TAB_KEYS.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    setTab(TAB_KEYS[nextIndex]);
    window.requestAnimationFrame(() => tabRefs.current[nextIndex!]?.focus());
  }

  /** 复制可执行命令：claim 只接受 taskId，不能用需求编号替代。 */
  async function copyCli(taskId: string) {
    const command = `workmesh claim --task ${taskId}`;
    try {
      if (!navigator.clipboard) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(command);
      setNotice(`已复制：${command}（在业务项目仓库根目录执行）`);
      setError('');
    } catch {
      setNotice(`无法写入剪贴板，请手动复制：${command}`);
    }
  }

  /** 打开单条确认抽屉时清掉上一次的确认错误，避免把旧错误带进新抽屉。 */
  function openChange(change: WorkbenchChangeItem) {
    setChangeError('');
    setChangeTarget(change);
  }

  async function ackChange() {
    if (!changeTarget) return;
    setChangeBusy(true);
    try {
      await changeApi.ack(changeTarget.recipientId, changeTarget.version);
      setChangeTarget(null);
      setChangeError('');
      setNotice('变更已确认。');
      setError('');
      await load();
    } catch (caught) {
      setChangeError(formatApiError(caught));
    } finally {
      setChangeBusy(false);
    }
  }

  const matchesFilters = (item: WorkbenchItem) =>
    (!query.trim() || itemSearchText(item).includes(query.trim().toLowerCase())) &&
    (!roleFilter || itemRoleKeys(item).includes(roleFilter)) &&
    (!reasonFilter ||
      (item.type === 'review' && workbenchReviewMatchesReason(item.data, reasonFilter)));
  const ownReviews = (snapshot?.reviews ?? []).filter(canDecideWorkbenchReview);
  const ownTasks = useMemo(
    () => (snapshot ? personalWorkbenchTasks(snapshot) : { ready: [], followups: [] }),
    [snapshot],
  );
  const signOffReviews = ownReviews.filter(
    (review) => isSignOffKind(review.kind) && matchesFilters({ type: 'review', data: review }),
  );
  const approvalReviews = ownReviews.filter(
    (review) => !isSignOffKind(review.kind) && matchesFilters({ type: 'review', data: review }),
  );
  const filteredChanges = (snapshot?.changes ?? []).filter((data) =>
    matchesFilters({ type: 'change', data }),
  );
  const filteredReady = ownTasks.ready.filter((data) => matchesFilters({ type: 'ready', data }));
  const filteredFollowups = ownTasks.followups.filter((data) =>
    matchesFilters({ type: 'followup', data }),
  );
  const counts = {
    signOffs: signOffReviews.length,
    approvals: approvalReviews.length,
    changes: filteredChanges.length,
    readyTasks: filteredReady.length,
    followups: filteredFollowups.length,
    total:
      signOffReviews.length +
      approvalReviews.length +
      filteredChanges.length +
      filteredReady.length +
      filteredFollowups.length,
  };

  const roleOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const review of snapshot?.reviews ?? [])
      if (review.role) map.set(review.role.key, review.role.title);
    for (const task of snapshot?.readyTasks ?? [])
      if (task.role) map.set(task.role.key, task.role.title);
    for (const task of snapshot?.followups ?? []) map.set(task.role.key, task.role.title);
    for (const change of snapshot?.changes ?? [])
      for (const role of change.pendingRoles) map.set(role.key, role.title);
    return [...map.entries()]
      .map(([key, title]) => ({ key, title }))
      .sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'));
  }, [snapshot]);

  const items = useMemo<WorkbenchItem[]>(() => {
    if (!snapshot) return [];
    const reviewItems = snapshot.reviews
      .filter(canDecideWorkbenchReview)
      .map((data) => ({ type: 'review' as const, data }));
    const changeItems = snapshot.changes.map((data) => ({ type: 'change' as const, data }));
    const readyItems = ownTasks.ready.map((data) => ({ type: 'ready' as const, data }));
    const followupItems = ownTasks.followups.map((data) => ({ type: 'followup' as const, data }));
    let base: WorkbenchItem[];
    if (tab === 'signOffs') base = reviewItems.filter((item) => isSignOffKind(item.data.kind));
    else if (tab === 'approvals')
      base = reviewItems.filter((item) => !isSignOffKind(item.data.kind));
    else if (tab === 'changes') base = changeItems;
    else if (tab === 'ready') base = readyItems;
    else if (tab === 'followups') base = followupItems;
    else if (tab === 'waiting')
      base = (snapshot.followups ?? [])
        .filter((item) => !item.actionable)
        .map((data) => ({ type: 'followup', data }));
    else if (tab === 'team') base = snapshot.readyTasks.map((data) => ({ type: 'ready', data }));
    else base = [...reviewItems, ...changeItems, ...readyItems, ...followupItems];

    const text = query.trim().toLowerCase();
    const filtered = base.filter((item) => {
      if (text && !itemSearchText(item).includes(text)) return false;
      if (roleFilter && !itemRoleKeys(item).includes(roleFilter)) return false;
      if (
        reasonFilter &&
        (item.type !== 'review' || !workbenchReviewMatchesReason(item.data, reasonFilter))
      )
        return false;
      return true;
    });

    const ageOf = (item: WorkbenchItem) => item.data.ageSeconds ?? -1;
    return [...filtered].sort((a, b) => {
      if (sort === 'impact') {
        const impactOf = (item: WorkbenchItem) =>
          item.type === 'followup' ? undefined : item.data.dependencyImpact;
        const left = impactOf(a);
        const right = impactOf(b);
        const score = (value: typeof left) =>
          value?.status === 'AVAILABLE' ? (value.readyAfterAction ?? -1) : -1;
        const difference =
          score(right) - score(left) || (right?.blocking ?? -1) - (left?.blocking ?? -1);
        if (difference) return difference;
      }
      if (a.data.ageSeconds === null) return b.data.ageSeconds === null ? 0 : 1;
      if (b.data.ageSeconds === null) return -1;
      if (sort === 'newest') return ageOf(a) - ageOf(b);
      if (sort === 'type') return itemRank(a) - itemRank(b) || ageOf(b) - ageOf(a);
      // "按项目"的组顺序在 groups 里排；组内仍按最久未处理。
      return ageOf(b) - ageOf(a);
    });
  }, [snapshot, ownTasks, tab, query, roleFilter, reasonFilter, sort]);

  const visibleActivity = scope ? activity.filter((item) => item.projectId === scope) : activity;

  const groups = useMemo(() => {
    const map = new Map<string, { projectName: string; items: WorkbenchItem[] }>();
    for (const item of items) {
      const group = map.get(item.data.projectId) ?? {
        projectName: item.data.projectName,
        items: [],
      };
      group.items.push(item);
      map.set(item.data.projectId, group);
    }
    const result = [...map.values()];
    if (sort === 'project') {
      result.sort((a, b) => a.projectName.localeCompare(b.projectName, 'zh-CN'));
    }
    return result;
  }, [items, sort]);

  /** 有任一筛选条件（搜索 / 角色 / 项目范围 / 非“全部”标签）时，空列表是“没有匹配项”。 */
  const hasActiveFilter =
    query.trim() !== '' || roleFilter !== '' || reasonFilter !== '' || tab !== 'all';
  const coverageStatus = workbenchCoverageStatus(snapshot?.coverage);
  /** 逾期审批置顶：到期未决定，跨项目按 dueAt 升序；旧响应缺字段时按空数组处理。 */
  const overdueApprovals = (snapshot?.overdueApprovals ?? [])
    .filter((overdue) =>
      ownReviews.some(
        (review) =>
          review.reviewId === overdue.reviewId &&
          review.slots.some(
            (slot) => slot.id === overdue.slotId && slot.viewerCanDecide && !slot.decided,
          ),
      ),
    )
    .sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt));
  const oldest = <T extends { ageSeconds: number | null }>(values: T[]): T | undefined =>
    [...values].sort((a, b) => (b.ageSeconds ?? -1) - (a.ageSeconds ?? -1))[0];
  const actions: Array<{
    key: Tab;
    label: string;
    count: number;
    age: number | null;
    open: () => void;
  }> = [
    ...(
      [
        { key: 'signOffs', label: '待签字', values: signOffReviews },
        { key: 'approvals', label: '待审批', values: approvalReviews },
      ] as const
    ).map(({ key, label, values }) => {
      const item = oldest([...values]);
      return {
        key,
        label,
        count: values.length,
        age: item?.ageSeconds ?? null,
        open: () => {
          if (item) navigate(`/reviews/${encodeURIComponent(item.reviewId)}`);
        },
      };
    }),
    {
      key: 'changes',
      label: '待确认变更',
      count: filteredChanges.length,
      age: oldest(filteredChanges)?.ageSeconds ?? null,
      open: () => {
        const item = oldest(filteredChanges);
        if (item) openChange(item);
      },
    },
    {
      key: 'ready',
      label: '本人可领取',
      count: filteredReady.length,
      age: oldest(filteredReady)?.ageSeconds ?? null,
      open: () => {
        const item = oldest(filteredReady);
        if (item)
          navigate(
            itemRequirementPath({ type: 'ready', data: item }) ??
              `/board?projectId=${encodeURIComponent(item.projectId)}`,
          );
      },
    },
    {
      key: 'followups',
      label: '澄清与返修',
      count: filteredFollowups.length,
      age: oldest(filteredFollowups)?.ageSeconds ?? null,
      open: () => {
        const item = oldest(filteredFollowups);
        if (item) navigate(followupPath(item));
      },
    },
  ];

  /** 批量按钮与提交只认“当前快照中仍存在且被选中”的变更。 */
  const batchTargets = useMemo<BatchChangeTarget[]>(() => {
    if (!snapshot) return [];
    return snapshot.changes
      .filter((change) => selectedChanges.has(change.recipientId))
      .map((change) => ({
        recipientId: change.recipientId,
        label: requirementLabel(change),
        version: change.version,
      }));
  }, [snapshot, selectedChanges]);

  /** 批量批准只包含“我可决定且未决定”的评审；每条仍按自己的版本与票据提交。 */
  const reviewBatchTargets = useMemo<BatchReviewTarget[]>(() => {
    if (!snapshot) return [];
    return snapshot.reviews.flatMap((review) => {
      if (!selectedReviews.has(review.reviewId)) return [];
      const slot = review.slots.find(
        (candidate) => candidate.viewerCanDecide && !candidate.decided,
      );
      if (!slot) return [];
      return [
        {
          reviewId: review.reviewId,
          projectId: review.projectId,
          slotId: slot.id,
          requiredRoleId: slot.requiredRoleId,
          expectedVersion: review.version,
          label: `${requirementLabel(review)} · ${review.role?.title ?? '未指定角色'} · v${review.version}`,
        },
      ];
    });
  }, [snapshot, selectedReviews]);

  /** 批量批准完成后的收尾：清空选择、提示结果、强制刷新工作台。 */
  function handleReviewBatchCompleted(summary: { approved: number; failed: number }) {
    setNotice(
      `批量批准完成：已批准 ${summary.approved} 条 · 未批准或待核实 ${summary.failed} 条；请查看逐项结果。`,
    );
  }

  function renderReview(review: WorkbenchReviewItem) {
    const item: WorkbenchItem = { type: 'review', data: review };
    const path = itemRequirementPath(item);
    const tracePath = itemRequirementPath(item, 'trace');
    // 兼容旧服务端响应：多实例滚动发布期间字段可能缺失。
    const kinds = review.evidence.artifactKinds ?? [];
    const checks = review.evidence.checks ?? { total: 0, failed: 0 };
    const codeRefs = review.evidence.codeRefs ?? 0;
    const decidableSlot = review.slots.find((slot) => slot.viewerCanDecide && !slot.decided);
    const attention = currentWorkbenchAttention(review);
    return (
      <article
        className="wb-row is-signOff"
        key={review.reviewId}
        onClick={(event) => {
          if ((event.target as HTMLElement).closest('button, input, a, summary')) return;
          if (path) navigate(path);
        }}
      >
        {decidableSlot && (
          <input
            type="checkbox"
            aria-label={`选择批量批准 ${requirementLabel(review)}`}
            checked={selectedReviews.has(review.reviewId)}
            onChange={() =>
              setSelectedReviews((current) => {
                const next = new Set(current);
                if (next.has(review.reviewId)) next.delete(review.reviewId);
                else next.add(review.reviewId);
                return next;
              })
            }
            onClick={(event) => event.stopPropagation()}
          />
        )}
        <div className="wb-row-main">
          <div className="wb-row-top">
            <span className="wb-type">{isSignOffKind(review.kind) ? '签字' : '审批'}</span>
            <span className="wb-row-context">{requirementLabel(review)}</span>
          </div>
          <div className="wb-row-detail">
            {review.stepDisplayName?.trim() || labelFor(STEP_LABELS, review.subjectLabel)} ·{' '}
            {review.role?.title ?? '未指定角色'} · 等待 {ageLabel(review.ageSeconds)}
          </div>
          <p className="wb-card-owner">
            状态：{labelFor(REVIEW_STATUS_LABELS, review.status)} · 当前负责人：服务端未提供姓名
          </p>
          <p className="wb-card-owner">
            下一步：{decidableSlot ? '打开评审并核验证据' : '查看评审与授权状态'}
          </p>
          <div className="wb-card-owner" aria-label="评审关注原因">
            {attention ? (
              <>
                {attention.reasons.map((reason) => (
                  <p key={reason.code}>
                    {WORKBENCH_REASON_LABELS[reason.code]}
                    {reason.code === 'REPORTED_CHECK_FAILED'
                      ? `：提交者报告 ${attention.reportedChecks.failed} 项失败，不代表独立执行核验`
                      : '：质量包正文、代码评审、讨论未查询；基线适用性未知'}
                    {' · '}责任角色：{reason.responsibleRole?.title ?? '待确认'}
                  </p>
                ))}
                <p>
                  原因采集：{attention.checkedAt} · 评审 v{attention.reviewVersion}
                </p>
              </>
            ) : (
              <p>详细证据待核验：服务端未提供同版本原因摘要，不能判断证据已通过。</p>
            )}
            <button
              className="ghost"
              onClick={() => navigate(`/reviews/${encodeURIComponent(review.reviewId)}`)}
            >
              查看证据与处理问题
            </button>
          </div>
          <DependencyImpactHint impact={review.dependencyImpact} />
          <details className="wb-card-details">
            <summary>证据与版本</summary>
            <div className="wb-row-context">
              证据 {review.evidence.artifactCount} 件
              {kinds.length ? `（${kinds.join(' / ')}）` : ''}
              {review.evidence.hasPr ? ' · 含 PR' : ''}
              {codeRefs ? ` · 代码引用 ${codeRefs}` : ''}
              {checks.total ? ` · 提交报告检查 ${checks.total} 项` : ''}
              {checks.failed ? `（其中 ${checks.failed} 项报告失败）` : ''} · v{review.version}
            </div>
            {tracePath && <Link to={tracePath}>查看需求信任链</Link>}
          </details>
        </div>
        <div className="wb-row-actions">
          <button
            className="primary"
            onClick={(event) => {
              event.stopPropagation();
              setReviewTarget(review.reviewId);
            }}
          >
            打开决定
            <ArrowRight size={14} />
          </button>
        </div>
      </article>
    );
  }

  function renderChange(change: WorkbenchChangeItem) {
    const fields = change.changedFields.length
      ? change.changedFields.map(changeFieldLabel).join(' / ')
      : '未标注字段';
    const roles = change.pendingRoles.length
      ? change.pendingRoles.map((role) => role.title).join(' / ')
      : '—';
    const item: WorkbenchItem = { type: 'change', data: change };
    const path = itemRequirementPath(item);
    return (
      <article
        className="wb-row is-change"
        key={change.recipientId}
        onClick={(event) => {
          if ((event.target as HTMLElement).closest('button, input, a, summary')) return;
          if (path) navigate(path);
        }}
      >
        <input
          type="checkbox"
          aria-label={`选择变更 ${requirementLabel(change)}`}
          checked={selectedChanges.has(change.recipientId)}
          onChange={() => toggleSelected(change.recipientId)}
          onClick={(event) => event.stopPropagation()}
        />
        <div className="wb-row-main">
          <div className="wb-row-top">
            <span className="wb-type">变更</span>
            <span className="wb-row-context">{requirementLabel(change)}</span>
          </div>
          <div className="wb-row-detail">
            变更字段：{fields} · 待确认：{roles} · 等待 {ageLabel(change.ageSeconds)}
          </div>
          <p className="wb-card-owner">状态：待确认 · 当前负责人：服务端未提供姓名</p>
          <p className="wb-card-owner">下一步：查看影响并确认已知悉；实际调整需另行交付与验收。</p>
          <DependencyImpactHint impact={change.dependencyImpact} />
          <details className="wb-card-details">
            <summary>变更版本与时间</summary>
            <div className="wb-row-context">
              变更版本 v{change.version} · {change.createdAt}
            </div>
          </details>
        </div>
        <div className="wb-row-actions">
          <button
            className="ghost"
            onClick={(event) => {
              event.stopPropagation();
              openChange(change);
            }}
          >
            去确认
          </button>
        </div>
      </article>
    );
  }

  function renderReady(task: WorkbenchReadyTaskItem) {
    const item: WorkbenchItem = { type: 'ready', data: task };
    const path = itemRequirementPath(item);
    const canClaim = task.claimEligibility?.canClaim === true;
    const nextAction = readyTaskNextAction(task);
    return (
      <article
        className="wb-row is-ready"
        key={task.taskId}
        onClick={(event) => {
          if ((event.target as HTMLElement).closest('button, input, a, summary')) return;
          if (path) navigate(path);
        }}
      >
        <div className="wb-row-main">
          <div className="wb-row-top">
            <span className="wb-type">任务</span>
            <span className="wb-row-context">{requirementLabel(task)}</span>
          </div>
          <div className="wb-row-detail">
            {task.role?.title ?? '未指定角色'} ·{' '}
            {task.stepDisplayName?.trim() || labelFor(STEP_LABELS, task.stepKey)} · 前置任务已完成 ·
            任务 {task.taskId.slice(0, 8)}
          </div>
          <p className="wb-card-owner">
            当前负责人：{task.responsibleUser?.email ?? '责任人信息待同步'} ·{' '}
            {canClaim ? '本人可领取' : task.claimEligibility ? '本人不可领取' : '领取资格待确认'}
          </p>
          <p className="wb-card-owner">下一步：{nextAction}</p>
          <DependencyImpactHint impact={task.dependencyImpact} />
        </div>
        <div className="wb-row-actions">
          <button
            className="ghost"
            onClick={(event) => {
              event.stopPropagation();
              if (path) navigate(path);
              else navigate(`/board?projectId=${encodeURIComponent(task.projectId)}`);
            }}
          >
            查看上下文
          </button>
          <button
            className="ghost"
            disabled={!canClaim}
            title={canClaim ? '复制本任务的领取命令' : nextAction}
            onClick={(event) => {
              event.stopPropagation();
              if (canClaim) void copyCli(task.taskId);
            }}
          >
            复制领取命令
          </button>
        </div>
      </article>
    );
  }

  function renderItem(item: WorkbenchItem) {
    if (item.type === 'followup') {
      const followup = item.data;
      return (
        <article className="wb-row" key={`${followup.kind}:${followup.targetId}`}>
          <div>
            <div className="wb-row-context">{requirementLabel(followup)}</div>
            <p className="wb-row-detail">
              {followup.role.title} · {labelFor(STEP_LABELS, followup.stepKey)} ·{' '}
              {followupAction(followup)} · {ageLabel(followup.ageSeconds)}
            </p>
          </div>
          <div className="wb-row-actions">
            {followup.kind === 'REWORK' && (
              <Link
                to={`/reviews/${encodeURIComponent(followup.targetId)}?projectId=${encodeURIComponent(followup.projectId)}`}
              >
                查看退回意见
              </Link>
            )}
            <Link className="ghost" to={followupPath(followup)}>
              {followup.actionable ? followupAction(followup) : '查看等待详情'}
            </Link>
          </div>
        </article>
      );
    }
    return item.type === 'review'
      ? renderReview(item.data)
      : item.type === 'change'
        ? renderChange(item.data)
        : renderReady(item.data);
  }

  const share = (value: number) => Math.round((value / Math.max(1, counts.total)) * 100);
  const scopeProjectName = projects.find((project) => project.id === scope)?.name;
  const systemDate = new Date()
    .toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' })
    .replaceAll('/', '.');
  // 数据新鲜度统一用 HH:mm；状态码用业务文案，过期/失败绝不显示成已同步。
  const dataClock = formatUpdatedAtClock(updatedAt ?? undefined);
  const dataStateCode =
    dataState === 'ready'
      ? '已更新'
      : dataState === 'stale'
        ? '数据可能已过期'
        : dataState === 'error'
          ? '加载失败'
          : '加载中';
  const dataStateText =
    dataState === 'error'
      ? '数据加载失败'
      : dataState === 'stale'
        ? `显示上次成功数据${dataClock ? ` · ${dataClock}` : ''}`
        : dataState === 'loading'
          ? snapshot
            ? '正在刷新数据…'
            : '正在加载数据…'
          : `已同步${dataClock ? ` · ${dataClock}` : ''}`;
  const scopeLabel = scope ? (scopeProjectName ?? '所选项目') : '全部项目';
  const refreshLabel = loading ? (snapshot ? '刷新中…' : '加载中…') : '刷新';
  /** 首屏没有任何快照时：数字一律显示占位，不能把「0 件待办」当成真实读数。 */
  const initialLoading = dataState === 'loading' && !snapshot;
  const countText = (value: number) => (!snapshot ? '—' : value);

  return (
    <section className="wb-page">
      <header className="command-head">
        <div className="command-topline">
          <span className="command-kicker">
            <i className="pulse-dot" />
            WORKMESH / 工作台
          </span>
          <span className="command-date">数据日期 {systemDate}</span>
        </div>
        <div className="command-row">
          <div>
            <h2>工作台</h2>
            <p className="page-sub">
              只回答一件事：现在有什么在等我。签字与确认仍由服务端校验版本与权限。
            </p>
            <p className="page-sub">范围：{scopeLabel}</p>
          </div>
          <div className="page-actions">
            <select
              className="select"
              aria-label="项目范围"
              value={scope}
              disabled={batchBusy || changeBusy}
              onChange={(event) => setScope(event.target.value)}
            >
              <option value="">全部项目</option>
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}（{project.key}）
                </option>
              ))}
            </select>
            <button className="ghost" onClick={() => void load()} disabled={loading}>
              <RefreshCw size={14} />
              {refreshLabel}
            </button>
          </div>
        </div>
        <div className="command-hero wb-action-summary">
          <div className="hero-total">
            <span className="hero-label">待处理事项</span>
            <strong>{!snapshot ? '--' : String(counts.total).padStart(2, '0')}</strong>
            <span className="hero-unit">件待办 · 已加载范围</span>
          </div>
          <section className="wb-priority-actions" aria-label="优先行动">
            <h3>现在可以处理</h3>
            {dataState === 'stale' && <p role="status">行动项可能已过期，请刷新后确认。</p>}
            {dataState === 'error' ? (
              <p>无法读取行动项，请重试加载工作台数据。</p>
            ) : initialLoading ? (
              <p>正在读取行动项…</p>
            ) : (
              <div className="wb-action-grid">
                {actions.map((action) => (
                  <article className="wb-action-card" key={action.key}>
                    <strong>
                      {action.label} · {action.count}
                    </strong>
                    <span>
                      {!action.count
                        ? '已加载范围内没有此类事项'
                        : action.age === null
                          ? '服务端未提供等待时间'
                          : `最早已等待 ${ageLabel(action.age)}`}
                    </span>
                    <button
                      type="button"
                      className="ghost"
                      disabled={!action.count}
                      onClick={action.open}
                    >
                      打开{action.label}
                    </button>
                  </article>
                ))}
              </div>
            )}
            {!!overdueApprovals.length && (
              <button
                className="primary"
                onClick={() =>
                  navigate(`/reviews/${encodeURIComponent(overdueApprovals[0].reviewId)}`)
                }
              >
                处理最早到期的逾期审批
              </button>
            )}
            <p className="page-sub">
              行动项按当前搜索和角色筛选统计；等待时间来自服务端，未提供业务优先级。
            </p>
          </section>
        </div>
      </header>

      {dataState === 'error' && !snapshot && (
        <ErrorState
          title="工作台加载失败"
          message="暂时无法读取工作台数据。"
          detail={error}
          onRetry={() => void load()}
          retryAriaLabel="重试加载工作台数据"
        />
      )}
      {dataState === 'stale' && snapshot && (
        <StaleDataBanner
          updatedAt={updatedAt ?? undefined}
          message="本次刷新失败，数据可能已经过期。"
          onRetry={() => void load()}
          retryAriaLabel="重试更新工作台数据"
        />
      )}
      {notice && (
        <p className="kb-notice" role="status">
          {notice}
        </p>
      )}
      {snapshot && snapshot.warnings.length > 0 && (
        <p className="page-sub" role="status">
          部分数据加载失败：{snapshot.warnings.join('；')}
        </p>
      )}
      {snapshot && (
        <section className="page-sub" aria-label="工作台查询范围">
          <strong>
            {coverageStatus === 'COMPLETE'
              ? '待办列表已读完'
              : coverageStatus === 'ERROR'
                ? '部分待办读取失败'
                : coverageStatus === 'PARTIAL'
                  ? '待办列表未完整加载'
                  : '待办列表覆盖范围未知'}
          </strong>
          <p>
            数量与筛选仅涵盖已加载的待办；原因筛选仅涵盖评审，不代表项目全量统计或证据核验结论。
          </p>
          {snapshot.coverage ? (
            <details>
              <summary>查看各类查询范围与采集时间</summary>
              <p>
                聚合时间：{snapshot.coverage.checkedAt}
                {dataState === 'stale' ? '（保留的旧快照）' : ''}
              </p>
              <ul>
                {snapshot.coverage.streams.map((stream) => (
                  <li key={`${stream.stream}:${stream.projectIds.join(',')}`}>
                    {workbenchStreamDescription(stream)} · 采集 {stream.checkedAt}
                    {stream.errorCode ? ` · ${stream.errorCode}` : ''}
                    {stream.status !== 'COMPLETE' && (
                      <button
                        className="ghost"
                        onClick={() => navigate(workbenchStreamPath(stream))}
                      >
                        打开相关列表
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </details>
          ) : (
            <p>服务端未提供分页与查询状态；零条记录不能证明当前范围没有待办。</p>
          )}
        </section>
      )}

      {!(dataState === 'error' && !snapshot) && (
        <>
          <div className="wb-commandbar">
            <span className="cmd-prompt">QUERY</span>
            <div className="wb-field wb-field-grow">
              <input
                aria-label="搜索待办"
                placeholder="搜索需求编号 / 标题 / 角色"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
            <div className="wb-field">
              <select
                aria-label="角色筛选"
                value={roleFilter}
                onChange={(event) => {
                  const value = event.target.value;
                  setRoleFilter(value);
                  try {
                    if (value) localStorage.setItem(ROLE_PREF_KEY, value);
                    else localStorage.removeItem(ROLE_PREF_KEY);
                  } catch {
                    // localStorage 不可写时只影响记忆，不影响筛选。
                  }
                }}
              >
                <option value="">全部角色</option>
                {roleOptions.map((role) => (
                  <option key={role.key} value={role.key}>
                    {role.title}
                  </option>
                ))}
              </select>
            </div>
            <div className="wb-field">
              <select
                aria-label="待办排序"
                value={sort}
                onChange={(event) => setSort(event.target.value as SortKey)}
              >
                <option value="oldest">最久未处理</option>
                <option value="impact">依赖影响与前置就绪</option>
                <option value="newest">最近更新</option>
                <option value="project">按项目</option>
                <option value="type">按类型</option>
              </select>
            </div>
            <div className="wb-field">
              <select
                aria-label="评审原因筛选"
                value={reasonFilter}
                onChange={(event) => setReasonFilter(event.target.value as WorkbenchReasonFilter)}
              >
                <option value="">全部原因</option>
                {Object.entries(WORKBENCH_REASON_LABELS).map(([code, label]) => (
                  <option key={code} value={code}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {tab === 'changes' && batchTargets.length > 0 && (
            <div className="toolbar">
              <button className="primary" onClick={() => setBatchOpen(true)}>
                批量确认 {batchTargets.length} 条
              </button>
              <button className="ghost" onClick={() => updateSelection(new Set())}>
                清空选择
              </button>
            </div>
          )}

          {reviewBatchTargets.length > 0 && (
            <div className="toolbar">
              <button className="primary" onClick={() => setReviewBatchOpen(true)}>
                批量批准 {reviewBatchTargets.length} 条
              </button>
              <button className="ghost" onClick={() => setSelectedReviews(new Set())}>
                清空选择
              </button>
            </div>
          )}

          <div className="wb-workspace">
            <div
              className="wb-stream"
              role="tabpanel"
              id="wb-tabpanel"
              aria-labelledby={`wb-tab-${tab}`}
            >
              {overdueApprovals.length > 0 && (
                <section className="wb-overdue" aria-label="逾期审批">
                  <div className="wb-overdue-head">
                    <strong>逾期审批 {overdueApprovals.length} 条</strong>
                    <small>到期未决定，按到期时间升序；升级只提醒，不会自动批准。</small>
                  </div>
                  <div className="wb-overdue-list">
                    {overdueApprovals.slice(0, 6).map((item) => (
                      <button
                        key={item.slotId}
                        type="button"
                        className="wb-overdue-row"
                        onClick={() => navigate(`/reviews/${encodeURIComponent(item.reviewId)}`)}
                      >
                        <span className="wb-overdue-project">{item.projectName}</span>
                        <span className="wb-overdue-slot">
                          {labelFor(STEP_LABELS, item.slotKey)}
                        </span>
                        <span className="wb-type">{item.kind}</span>
                        <span className="wb-overdue-age">逾期 {ageLabel(item.overdueSeconds)}</span>
                        {item.escalated && <span className="status-tag">已升级</span>}
                      </button>
                    ))}
                  </div>
                </section>
              )}
              <div className="wb-stats">
                <button
                  className={`wb-stat${tab === 'signOffs' ? ' is-active' : ''}`}
                  onClick={() => setTab('signOffs')}
                >
                  <span className="wb-stat-index">01</span>
                  <span
                    className="wb-stat-orbit"
                    style={{
                      background: `conic-gradient(#22d3ee ${share(counts.signOffs)}%, #e2e8f0 0)`,
                    }}
                  />
                  <span className="wb-stat-value">{countText(counts.signOffs)}</span>
                  <span className="wb-stat-label">待签字</span>
                  <span className="wb-stat-hint">任务验收等你落锤</span>
                </button>
                <button
                  className={`wb-stat${tab === 'approvals' ? ' is-active' : ''}`}
                  onClick={() => setTab('approvals')}
                >
                  <span className="wb-stat-index">02</span>
                  <span
                    className="wb-stat-orbit"
                    style={{
                      background: `conic-gradient(#3b82f6 ${share(counts.approvals)}%, #e2e8f0 0)`,
                    }}
                  />
                  <span className="wb-stat-value">{countText(counts.approvals)}</span>
                  <span className="wb-stat-label">待审批</span>
                  <span className="wb-stat-hint">PRD / 知识发布</span>
                </button>
                <button
                  className={`wb-stat${tab === 'changes' ? ' is-active' : ''}`}
                  onClick={() => setTab('changes')}
                >
                  <span className="wb-stat-index">03</span>
                  <span
                    className="wb-stat-orbit"
                    style={{
                      background: `conic-gradient(#fbbf24 ${share(counts.changes)}%, #e2e8f0 0)`,
                    }}
                  />
                  <span className="wb-stat-value">{countText(counts.changes)}</span>
                  <span className="wb-stat-label">待确认变更</span>
                  <span className="wb-stat-hint">角色确认已知悉</span>
                </button>
                <button
                  className={`wb-stat${tab === 'ready' ? ' is-active' : ''}`}
                  onClick={() => setTab('ready')}
                >
                  <span className="wb-stat-index">04</span>
                  <span
                    className="wb-stat-orbit"
                    style={{
                      background: `conic-gradient(#34d399 ${share(counts.readyTasks)}%, #e2e8f0 0)`,
                    }}
                  />
                  <span className="wb-stat-value">{countText(counts.readyTasks)}</span>
                  <span className="wb-stat-label">待领取</span>
                  <span className="wb-stat-hint">前置任务已完成，按责任分配领取</span>
                </button>
              </div>

              <div className="wb-toolbar">
                <div
                  className="wb-tabs"
                  role="tablist"
                  aria-label="待办类型"
                  onKeyDown={onTabKeyDown}
                >
                  {TAB_KEYS.map((key, index) => (
                    <button
                      key={key}
                      role="tab"
                      id={`wb-tab-${key}`}
                      aria-selected={tab === key}
                      aria-controls="wb-tabpanel"
                      tabIndex={tab === key ? 0 : -1}
                      ref={(node) => {
                        tabRefs.current[index] = node;
                      }}
                      className={`wb-tab${tab === key ? ' is-active' : ''}`}
                      onClick={() => setTab(key)}
                    >
                      {TAB_LABELS[key]}
                      <span>
                        {countText(
                          key === 'all'
                            ? counts.total
                            : key === 'signOffs'
                              ? counts.signOffs
                              : key === 'approvals'
                                ? counts.approvals
                                : key === 'changes'
                                  ? counts.changes
                                  : key === 'ready'
                                    ? counts.readyTasks
                                    : key === 'followups'
                                      ? counts.followups
                                      : key === 'waiting'
                                        ? (snapshot?.followups?.filter(
                                            (data) =>
                                              !data.actionable &&
                                              matchesFilters({ type: 'followup', data }),
                                          ).length ?? 0)
                                        : (snapshot?.readyTasks.filter((data) =>
                                            matchesFilters({ type: 'ready', data }),
                                          ).length ?? 0),
                        )}
                      </span>
                    </button>
                  ))}
                </div>
                {updatedAt && (
                  <span className="wb-updated">
                    更新于 {formatUpdatedAtClock(updatedAt) ?? '—'}
                  </span>
                )}
              </div>

              {loading && !snapshot && (
                <div className="wb-list" role="status" aria-live="polite" aria-busy="true">
                  <span className="visually-hidden">正在加载待办列表…</span>
                  {[0, 1, 2].map((index) => (
                    <div className="wb-row skeleton-row" key={index}>
                      <div className="skeleton-line" />
                      <div className="skeleton-line short" />
                    </div>
                  ))}
                </div>
              )}

              {!loading && dataState !== 'error' && projects.length === 0 && (
                <EmptyState
                  title="你还不是任何项目的成员"
                  description="让项目管理员把你加入项目后，待办才会出现在这里。"
                  hint="加入项目后重新加载工作台即可看到待办。"
                />
              )}

              {snapshot && dataState !== 'error' && projects.length > 0 && items.length === 0 && (
                <>
                  {hasActiveFilter ? (
                    <EmptyState
                      title="当前筛选没有匹配项"
                      description="已加载范围内没有符合当前搜索词或筛选条件的待办；可以清除筛选后再看。"
                      variant="no-match"
                    >
                      <div className="wb-empty-actions">
                        {query.trim() !== '' && (
                          <button className="ghost" onClick={() => setQuery('')}>
                            清除搜索
                          </button>
                        )}
                        {roleFilter !== '' && (
                          <button className="ghost" onClick={() => setRoleFilter('')}>
                            清除角色筛选
                          </button>
                        )}
                        {reasonFilter !== '' && (
                          <button className="ghost" onClick={() => setReasonFilter('')}>
                            清除原因筛选
                          </button>
                        )}
                        {tab !== 'all' && (
                          <button className="ghost" onClick={() => setTab('all')}>
                            查看全部
                          </button>
                        )}
                        {scope !== '' && (
                          <button className="ghost" onClick={() => setScope('')}>
                            查看全部项目
                          </button>
                        )}
                      </div>
                    </EmptyState>
                  ) : (
                    <EmptyState
                      title={
                        coverageStatus === 'COMPLETE' ? '现在没有待办' : '已加载范围内没有待办'
                      }
                      description={
                        coverageStatus === 'COMPLETE'
                          ? `当前范围：${scopeLabel}。本次待办列表已读完；有新的交付或确认时，刷新后会出现在这里。`
                          : `当前范围：${scopeLabel}。列表存在未加载、读取失败或未知范围，请检查查询状态并刷新或打开相关列表。`
                      }
                      variant="waiting"
                      actionLabel="打开看板"
                      onAction={() => navigate('/board')}
                    />
                  )}
                </>
              )}

              {items.length > 0 && scope && (
                <div className="wb-list">{items.map((item) => renderItem(item))}</div>
              )}

              {items.length > 0 && !scope && (
                <div className="wb-list">
                  {groups.map((group) => (
                    <section className="wb-group" key={group.projectName}>
                      <div className="wb-group-head">
                        <h3>{group.projectName}</h3>
                        <span>{group.items.length} 件</span>
                      </div>
                      {group.items.map((item) => renderItem(item))}
                    </section>
                  ))}
                </div>
              )}
            </div>

            <aside className="wb-rail">
              <div className="rail-card">
                <div className="rail-head">
                  <span className="rail-label">数据状态</span>
                  <span className="rail-code">{dataStateCode}</span>
                </div>
                <div className="rail-status">
                  {dataState === 'ready' && <i className="pulse-dot" aria-hidden="true" />}
                  {dataStateText}
                </div>
                <dl className="rail-meta">
                  <div>
                    <dt>范围</dt>
                    <dd>{scope ? (scopeProjectName ?? '单个项目') : '全部项目'}</dd>
                  </div>
                  <div>
                    <dt>项目数</dt>
                    <dd>{initialLoading ? '—' : projects.length}</dd>
                  </div>
                  <div>
                    <dt>更新时间</dt>
                    <dd>{dataClock ?? '—'}</dd>
                  </div>
                </dl>
              </div>

              <div className="rail-card">
                <div className="rail-head">
                  <span className="rail-label">最近活动</span>
                  <span className="rail-code">{visibleActivity.length}</span>
                </div>
                {visibleActivity.length === 0 ? (
                  initialLoading ? (
                    <InlineLoading label="正在加载最近活动…" />
                  ) : (
                    <p className="detail-empty">还没有审计事件。</p>
                  )
                ) : (
                  <div className="rail-feed">
                    {visibleActivity.slice(0, 6).map((item) => (
                      <div className="rail-feed-item" key={item.id}>
                        <span className="rail-feed-time">
                          {formatUpdatedAtClock(item.createdAt) ?? '—'}
                        </span>
                        <span className="rail-feed-body">
                          <strong>{labelFor(ACTION_LABELS, item.action)}</strong>
                          <small>
                            {item.projectName ?? '—'} · {item.actor?.email ?? '系统'}
                          </small>
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="rail-card rail-command">
                <span className="rail-label">Agent 操作提示</span>
                <code>workmesh claim --task &lt;taskId&gt;</code>
              </div>
            </aside>
          </div>
        </>
      )}

      <DeferredBatchChangeAcknowledge
        open={batchOpen}
        targets={batchTargets}
        getCurrentTargets={() =>
          (snapshotRef.current?.changes ?? []).map((change) => ({
            recipientId: change.recipientId,
            label: requirementLabel(change),
            version: change.version,
          }))
        }
        onAcknowledged={(recipientId) => {
          if (!selectionRef.current.has(recipientId)) return;
          const next = new Set(selectionRef.current);
          next.delete(recipientId);
          updateSelection(next);
        }}
        refresh={() => load()}
        onCompleted={(confirmed) => setNotice(`已确认 ${confirmed} 条变更。`)}
        onBusyChange={setBatchBusy}
        onClose={() => setBatchOpen(false)}
      />

      <DeferredBatchReviewApprove
        open={reviewBatchOpen}
        targets={reviewBatchTargets}
        onClose={() => {
          setReviewBatchOpen(false);
          setSelectedReviews(new Set());
          void load();
        }}
        onCompleted={handleReviewBatchCompleted}
      />

      <ReviewDecisionDrawer
        reviewId={reviewTarget}
        onClose={() => setReviewTarget(null)}
        onDecisionCommitted={() => {
          setReviewTarget(null);
          void load();
        }}
      />

      <DeferredChangeDrawer
        change={changeTarget}
        busy={changeBusy}
        error={changeError}
        onClose={() => {
          if (changeBusy) return;
          setChangeTarget(null);
          setChangeError('');
        }}
        onAck={() => void ackChange()}
      />
    </section>
  );
}
