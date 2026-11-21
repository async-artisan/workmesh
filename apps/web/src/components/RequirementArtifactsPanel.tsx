import { useMemo } from 'react';
import type { RequirementArtifactDetail } from '../api/resources';
import { ARTIFACT_KIND_LABELS, labelFor } from '../lib/labels';
import { LazyCodeEvidenceStatus } from './CodeEvidenceStatus';
import { FullValueDisclosure } from './FullValueDisclosure';

const EXPECTED_ARTIFACT_KINDS = ['PRD', 'DESIGN', 'IMPL', 'CASES', 'RELEASE'];

export function shortArtifactDigest(value: string): string {
  return value.length > 12 ? `${value.slice(0, 12)}…` : value;
}

function artifactChecks(value: unknown): Array<{
  code: string;
  passed: boolean;
  source: 'AGENT_REPORTED' | 'EXTERNAL_REFERENCE';
  evidence?: { provider: string; url: string };
}> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const record = item as Record<string, unknown>;
    if (typeof record.code !== 'string' || typeof record.passed !== 'boolean') return [];
    const evidence = record.evidence;
    const externalEvidence =
      record.source === 'EXTERNAL_REFERENCE' &&
      evidence &&
      typeof evidence === 'object' &&
      typeof (evidence as Record<string, unknown>).provider === 'string' &&
      typeof (evidence as Record<string, unknown>).url === 'string'
        ? (evidence as { provider: string; url: string })
        : undefined;
    return [
      {
        code: record.code,
        passed: record.passed,
        source: externalEvidence ? 'EXTERNAL_REFERENCE' : 'AGENT_REPORTED',
        ...(externalEvidence ? { evidence: externalEvidence } : {}),
      },
    ];
  });
}

export function RequirementArtifactsPanel({
  artifacts,
  count,
  onCopyPath,
}: {
  artifacts: RequirementArtifactDetail[];
  count: number;
  onCopyPath: (path: string) => void;
}) {
  const groups = useMemo(() => {
    const map = new Map<string, RequirementArtifactDetail[]>();
    for (const artifact of artifacts) {
      const group = map.get(artifact.kind) ?? [];
      group.push(artifact);
      map.set(artifact.kind, group);
    }
    return map;
  }, [artifacts]);
  const missingArtifactKinds = EXPECTED_ARTIFACT_KINDS.filter((kind) => !groups.has(kind));

  return (
    <div className="detail-card">
      <div className="detail-card-head">
        <h3>
          交付物<small>{count}</small>
        </h3>
      </div>
      {groups.size === 0 ? (
        <p className="detail-empty">还没有交付物；Agent 交付后会出现在这里。</p>
      ) : (
        <div className="artifact-groups">
          {[...groups].map(([kind, items]) => (
            <div className="artifact-group" key={kind}>
              <div className="task-group-head">
                <strong>{labelFor(ARTIFACT_KIND_LABELS, kind)}</strong>
                <span className="task-row-meta">{items.length} 件</span>
              </div>
              {items.map((artifact) => {
                const checks = artifactChecks(artifact.checks);
                const failed = checks.filter((check) => !check.passed);
                return (
                  <div className="task-row" key={artifact.id} style={{ flexWrap: 'wrap' }}>
                    <div className="task-row-main">
                      <div className="task-row-top">
                        <strong className="cell-mono">
                          {artifact.repoPath ?? artifact.mediaType}
                        </strong>
                        <span className="status-tag">{artifact.mediaType}</span>
                        <span className="task-row-meta">{artifact.byteLength} B</span>
                      </div>
                      <div className="task-row-meta cell-mono">
                        <FullValueDisclosure
                          label="sha256"
                          value={artifact.sha256}
                          preview={shortArtifactDigest(artifact.sha256)}
                        />
                        {artifact.commitSha && (
                          <>
                            {' · '}
                            <FullValueDisclosure
                              label="commit"
                              value={artifact.commitSha}
                              preview={artifact.commitSha.slice(0, 8)}
                            />
                          </>
                        )}
                      </div>
                      {artifact.summary && <div className="task-row-meta">{artifact.summary}</div>}
                      {checks.length > 0 && (
                        <div className="artifact-checks">
                          <span>
                            校验 {checks.length - failed.length}/{checks.length}
                          </span>
                          <span>
                            Agent 自述{' '}
                            {checks.filter((check) => check.source === 'AGENT_REPORTED').length}
                          </span>
                          <span>
                            外部引用{' '}
                            {checks.filter((check) => check.source === 'EXTERNAL_REFERENCE').length}
                            （未核验）
                          </span>
                          {failed.map((check) => (
                            <span className="status-tag is-danger" key={check.code}>
                              {check.code} 失败
                            </span>
                          ))}
                          {checks
                            .filter(
                              (check) => check.source === 'EXTERNAL_REFERENCE' && check.evidence,
                            )
                            .map((check) => (
                              <a
                                className="status-tag"
                                href={
                                  check.evidence!.url.startsWith('https://')
                                    ? check.evidence!.url
                                    : undefined
                                }
                                target="_blank"
                                rel="noreferrer"
                                key={`${check.code}:evidence`}
                              >
                                查看 {check.evidence!.provider} 引用
                              </a>
                            ))}
                        </div>
                      )}
                    </div>
                    {artifact.repoPath && (
                      <div className="task-row-actions">
                        <button className="ghost" onClick={() => onCopyPath(artifact.repoPath!)}>
                          复制路径
                        </button>
                      </div>
                    )}
                    {(artifact.storage === 'GIT_REF' || artifact.commitSha) &&
                      artifact.artifactSetId && (
                        <div style={{ flex: '0 0 100%', minWidth: 0 }}>
                          <LazyCodeEvidenceStatus artifactSetId={artifact.artifactSetId} />
                        </div>
                      )}
                  </div>
                );
              })}
            </div>
          ))}
          {missingArtifactKinds.map((kind) => (
            <div className="artifact-missing" key={kind}>
              <strong>{labelFor(ARTIFACT_KIND_LABELS, kind)}</strong>
              <span>缺失 · 等待对应任务交付</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
