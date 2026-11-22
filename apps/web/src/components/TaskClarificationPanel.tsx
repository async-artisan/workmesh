import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import {
  CLARIFICATION_TEXT_MAX_LENGTH,
  type ClarificationAnswer,
  type ClarificationMutationResult,
  type ClarificationPage,
  type ClarificationResponsePage,
  type ClarificationResponseView,
} from '@workmesh/shared';
import { ApiError, formatApiError } from '../api/client';
import { clarificationApi } from '../api/resources';
import { formatDateTime } from '../lib/datetime';
import { invalidateWorkbenchSnapshot } from '../lib/workbenchSnapshot';

const STATUS = { OPEN: '待答复', DEFERRED: '已延期', CONFIRMED: '已确认' };
const RESTORATION: Record<ClarificationMutationResult['restoration'], string> = {
  RESUMED: '已解除这次澄清造成的任务阻塞。',
  PENDING: '仍有其他澄清未确认，未恢复任务。',
  OTHER_BLOCK: '任务仍受其他状态或阻塞原因限制，未自动恢复。',
  BASELINE_STALE: '当前基线或快照不再匹配，未自动恢复。',
  DEPENDENCIES: '前置任务尚未完成，未自动恢复。',
  UNCHANGED: '任务工作状态未改变。',
};

function Response({ value }: { value: ClarificationResponseView }) {
  return (
    <div style={{ overflowWrap: 'anywhere' }}>
      <strong>
        {value.decision === 'CONFIRM' ? '确认' : '延期'} · v{value.version}
      </strong>
      <p>
        {value.author.label} · {formatDateTime(value.createdAt)}
      </p>
      <p style={{ whiteSpace: 'pre-wrap' }}>{value.body}</p>
    </div>
  );
}

type Props = {
  taskId: string;
  focusId?: string;
  onTaskChanged: (signal: AbortSignal) => Promise<void>;
};
type Draft = ClarificationAnswer & { id: string };

export function TaskClarificationPanel(props: Props) {
  const [open, setOpen] = useState(Boolean(props.focusId));
  const [focused, setFocused] = useState(Boolean(props.focusId));
  const regionId = useId();
  return (
    <section aria-label="任务澄清">
      <button
        type="button"
        className="ghost"
        aria-expanded={open}
        aria-controls={regionId}
        onClick={() => setOpen((value) => !value)}
      >
        {open ? '收起澄清问题' : '查看澄清问题'}
      </button>
      <div id={regionId}>
        {open && focused && (
          <button type="button" className="ghost" onClick={() => setFocused(false)}>
            查看该任务的全部澄清
          </button>
        )}
        {open && (
          <Clarifications
            key={focused ? props.focusId : props.taskId}
            {...props}
            focusId={focused ? props.focusId : undefined}
          />
        )}
      </div>
    </section>
  );
}

function Clarifications({ taskId, focusId, onTaskChanged }: Props) {
  const [page, setPage] = useState<ClarificationPage | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [history, setHistory] = useState<(ClarificationResponsePage & { id: string }) | null>(null);
  const lifecycle = useRef<{ controller: AbortController; running: boolean } | null>(null);
  const intent = useRef<{ payload: string; key: string } | null>(null);
  const answerId = useId();

  const run = useCallback(async (work: (signal: AbortSignal) => Promise<void>) => {
    const scope = lifecycle.current;
    if (!scope || scope.running) return;
    scope.running = true;
    setBusy(true);
    setError('');
    try {
      await work(scope.controller.signal);
    } catch (caught) {
      if (!scope.controller.signal.aborted) {
        if (caught instanceof ApiError && [401, 403, 404].includes(caught.status)) {
          setPage(null);
          setHistory(null);
          setDraft(null);
        }
        setError(formatApiError(caught));
      }
    } finally {
      scope.running = false;
      if (!scope.controller.signal.aborted) setBusy(false);
    }
  }, []);

  const load = useCallback(
    (cursor?: string) =>
      run(async (signal) => {
        const next = await clarificationApi.list(taskId, cursor, signal, focusId);
        if (signal.aborted) return;
        setPage((previous) => ({
          ...next,
          items: cursor && previous ? [...previous.items, ...next.items] : next.items,
        }));
        if (!cursor) setHistory(null);
      }),
    [taskId, focusId, run],
  );

  useEffect(() => {
    const controller = new AbortController();
    lifecycle.current = { controller, running: false };
    void load();
    return () => controller.abort();
  }, [load]);

  function loadHistory(id: string, beforeVersion?: number) {
    void run(async (signal) => {
      const next = await clarificationApi.responses(taskId, id, beforeVersion, signal);
      if (signal.aborted) return;
      setHistory((previous) => ({
        ...next,
        id,
        items:
          beforeVersion !== undefined && previous?.id === id
            ? [...previous.items, ...next.items]
            : next.items,
      }));
    });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const item = page?.items.find((value) => value.id === draft?.id);
    if (
      !page?.canRespond ||
      !draft ||
      !item ||
      item.taskGeneration !== page.task.generation ||
      item.status === 'CONFIRMED' ||
      draft.expectedVersion !== item.version ||
      draft.expectedTaskVersion !== page.task.version ||
      error ||
      busy ||
      !draft.body.trim()
    )
      return;
    const { id, ...answer } = draft;
    const body = { ...answer, body: answer.body.trim() };
    await run(async (signal) => {
      const payload = JSON.stringify({ id, body });
      if (intent.current?.payload !== payload)
        intent.current = { payload, key: crypto.randomUUID() };
      const result = await clarificationApi.answer(taskId, id, body, intent.current.key, signal);
      invalidateWorkbenchSnapshot();
      if (signal.aborted) return;
      intent.current = null;
      setDraft(null);
      setHistory(null);
      setNotice(
        result.replayed
          ? '该答复已登记；请以最新任务状态为准。'
          : `答复已记录。${RESTORATION[result.restoration]}`,
      );
      const [next] = await Promise.all([
        clarificationApi.list(taskId, undefined, signal, focusId),
        result.restoration === 'RESUMED' || result.replayed ? onTaskChanged(signal) : undefined,
      ]);
      if (!signal.aborted) setPage(next);
    });
  }

  return (
    <div>
      <button type="button" className="ghost" disabled={busy} onClick={() => void load()}>
        刷新澄清
      </button>
      {busy && <p role="status">正在处理澄清…</p>}
      {error && <p role="alert">澄清操作未核实：{error}。请刷新后核对原答复再继续。</p>}
      {notice && <p role="status">{notice}</p>}
      {page && (
        <>
          <p>
            任务第 {page.task.generation} 代 · v{page.task.version}。答复不发布需求，也不批准交付。
          </p>
          {page.items.length === 0 && !error && <p>尚未登记澄清。</p>}
          <ul className="detail-list" aria-label="澄清问题记录">
            {page.items.map((item) => {
              const current = item.taskGeneration === page.task.generation;
              const editable = page.canRespond && current && item.status !== 'CONFIRMED';
              const staleDraft =
                draft?.id === item.id &&
                (draft.expectedVersion !== item.version ||
                  draft.expectedTaskVersion !== page.task.version);
              const answers = history?.id === item.id ? history : null;
              return (
                <li key={item.id} style={{ overflowWrap: 'anywhere' }}>
                  <strong>
                    {STATUS[item.status]} · {current ? '当前代次' : '历史代次'}{' '}
                    {item.taskGeneration} · {item.blocksTask ? '阻塞提问' : '非阻塞提问'}
                  </strong>
                  <p>
                    {item.author.label} · {formatDateTime(item.createdAt)}
                  </p>
                  <p style={{ whiteSpace: 'pre-wrap' }}>{item.question}</p>
                  {item.snapshotId && (
                    <p>
                      引用快照 <code>{item.snapshotId}</code>
                    </p>
                  )}
                  {item.dependsOnTaskId && (
                    <p>
                      引用前置任务 <code>{item.dependsOnTaskId}</code>
                    </p>
                  )}
                  {answers ? (
                    <>
                      {answers.items.map((response) => (
                        <Response key={response.id} value={response} />
                      ))}
                      {answers.nextBeforeVersion !== null && (
                        <button
                          type="button"
                          className="ghost"
                          disabled={busy}
                          onClick={() => loadHistory(item.id, answers.nextBeforeVersion!)}
                        >
                          更多早期答复
                        </button>
                      )}
                    </>
                  ) : (
                    item.latestResponse && <Response value={item.latestResponse} />
                  )}
                  {!answers && item.version > 2 && (
                    <button
                      type="button"
                      className="ghost"
                      disabled={busy}
                      onClick={() => loadHistory(item.id)}
                    >
                      查看答复历史
                    </button>
                  )}
                  {editable && draft?.id !== item.id && (
                    <button
                      type="button"
                      className="ghost"
                      disabled={busy || !!error}
                      onClick={() =>
                        setDraft({
                          id: item.id,
                          decision: 'CONFIRM',
                          body: '',
                          expectedVersion: item.version,
                          expectedTaskVersion: page.task.version,
                        })
                      }
                    >
                      答复问题
                    </button>
                  )}
                  {editable && draft?.id === item.id && (
                    <form onSubmit={(event) => void submit(event)}>
                      {staleDraft && <p role="status">版本已变化，请取消后核对最新问题再答复。</p>}
                      <fieldset disabled={busy || !!error || staleDraft}>
                        <legend>人工答复</legend>
                        <label>
                          处理方式{' '}
                          <select
                            value={draft.decision}
                            onChange={(event) =>
                              setDraft({
                                ...draft,
                                decision: event.target.value === 'DEFER' ? 'DEFER' : 'CONFIRM',
                              })
                            }
                          >
                            <option value="CONFIRM">确认答案</option>
                            <option value="DEFER">延期（不解除阻塞）</option>
                          </select>
                        </label>
                        <label htmlFor={answerId}>答案或延期说明</label>
                        <textarea
                          id={answerId}
                          required
                          maxLength={CLARIFICATION_TEXT_MAX_LENGTH}
                          value={draft.body}
                          onChange={(event) => setDraft({ ...draft, body: event.target.value })}
                        />
                        <button type="submit" className="primary" disabled={!draft.body.trim()}>
                          提交人工答复
                        </button>
                      </fieldset>
                      <button
                        type="button"
                        className="ghost"
                        disabled={busy}
                        onClick={() => setDraft(null)}
                      >
                        取消答复
                      </button>
                    </form>
                  )}
                </li>
              );
            })}
          </ul>
          {page.nextCursor && (
            <button
              type="button"
              className="ghost"
              disabled={busy}
              onClick={() => void load(page.nextCursor!)}
            >
              更多早期问题
            </button>
          )}
        </>
      )}
    </div>
  );
}
