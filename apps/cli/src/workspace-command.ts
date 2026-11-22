import type { Command } from 'commander';
import { resolve } from 'node:path';
import {
  emitLocal,
  flag,
  jsonMode,
  optionsOf,
  str,
  withIO,
  workspaceDirOf,
  type Options,
} from './command-io';
import { configHome } from './config';
import { assertDoctorReady, runDoctor } from './doctor';
import { CliError } from './errors';
import { runWorkspaceRecover, type WorkspaceRecoverReport } from './workspace-recover';
import { runWorkspaceDiscover, type WorkspaceDiscoverResult } from './workspace-discover';
import { runWorkspaceBind, type WorkspaceBindResult } from './workspace-bind';
import { runWorkspaceStatus, type WorkspaceStatusReport } from './workspace-status';
import {
  runMigrationApply,
  runMigrationDryRun,
  runMigrationInspect,
  runMigrationResolve,
} from './workspace-migrate';
import {
  runWorkspaceInit,
  type WorkspaceInitResult,
  type WorkspaceInitStage,
} from './workspace-init';

const INIT_STAGE_LABELS: Record<WorkspaceInitStage, string> = {
  PREFLIGHT: '检查本机环境和服务',
  CONSENT: '确认本地凭据存储',
  LOCK: '取得初始化锁',
  ENROLLMENT: '校验并消费接入码',
  AUTHORIZATION: '等待浏览器授权',
  DEFINITION: '读取并校验项目定义',
  WORKSPACE: '保存工作区配置',
  INDEX: '登记本机工作区索引',
  CACHE: '保存定义缓存',
  COMPLETE: '接入完成',
};

export function renderWorkspaceRecovery(result: WorkspaceRecoverReport): void {
  console.log(`初始化恢复：${result.state}（${result.mode}）`);
  console.log(
    `配置一致=${result.checks.workspace}；索引一致=${result.checks.userIndex}；计划摘要一致=${result.checks.planDigest}`,
  );
  for (const reason of result.reasonCodes) console.log(`提示：${reason}`);
  for (const file of result.writes) console.log(`已处理：${file}`);
  console.log(`下一步：${result.nextAction}`);
}

export function registerWorkspaceCommands(program: Command): Command {
  const workspaceCommand = program
    .command('workspace')
    .description('项目工作区：init / discover / bind / onboard / status / recover / migrate');

  function workspaceRootOf(options: Options, raw: Options): string {
    return str(raw, 'root') ?? workspaceDirOf(options);
  }

  withIO(
    workspaceCommand
      .command('init')
      .description('接入码初始化：消费码 → 设备授权 → 精确 revision 校验 → 原子写 v2 配置')
      .requiredOption('--join <code>', 'Web 生成的一次性接入码（不落盘）')
      .requiredOption('--role <key>', '业务角色 key，例如 backend（浏览器最终确认）')
      .option('--root <dir>', '工作区根目录（默认 --dir 或 cwd）')
      .option('--host <host>', 'codex | claude-code（默认 codex）')
      .option('--apply', '确认后消费接入码并写入本机配置（默认只做前置检查与计划）', false)
      .option('--yes', '非交互确认（仍需 --apply 才写入）', false)
      .option('--timeout <seconds>', '设备授权等待秒数')
      .option('--client-name <name>', '授权页显示的客户端名', 'workmesh-workspace-init'),
  ).action(async (raw: Options, command: Command) => {
    const io = optionsOf(command);
    const api = str(io, 'api');
    if (!api)
      throw new CliError(
        'INVALID_REQUEST',
        'workspace init --join 首次接入必须显式提供 --api <base>（工作区尚无平台配置）',
      );
    const timeoutSeconds = str(raw, 'timeout') ? Number(str(raw, 'timeout')) : undefined;
    if (timeoutSeconds !== undefined && (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0))
      throw new CliError('VALIDATION_FAILED', '--timeout 必须是正数秒');
    const result: WorkspaceInitResult = await runWorkspaceInit({
      root: workspaceRootOf(io, raw),
      joinCode: str(raw, 'join') ?? '',
      api,
      role: str(raw, 'role') ?? '',
      host: str(raw, 'host'),
      configHome: configHome(str(io, 'config-home')),
      apply: flag(raw, 'apply'),
      yes: flag(raw, 'yes'),
      clientName: str(raw, 'client-name'),
      timeoutMs: timeoutSeconds ? Math.floor(timeoutSeconds * 1000) : undefined,
      preflight: async () =>
        assertDoctorReady(
          await runDoctor({
            workspaceDir: resolve(workspaceRootOf(io, raw)),
            configHome: configHome(str(io, 'config-home')),
            api,
            role: str(raw, 'role'),
            online: true,
            probeStorage: true,
            checkPackage: false,
          }),
        ),
      onStage: (stage) => {
        if (!jsonMode(command)) process.stderr.write(`接入阶段：${INIT_STAGE_LABELS[stage]}\n`);
      },
    });
    emitLocal(command, result, () => {
      if (result.mode === 'plan') {
        console.log(`接入计划（${result.platform.origin}${result.platform.apiBasePath}）`);
        console.log(`角色：${result.role}  宿主：${result.host}`);
        console.log(`业务工作目录：${resolve(workspaceRootOf(io, raw))}`);
        console.log('将写入：');
        for (const path of result.wouldWrite) console.log(`  ${path}`);
        console.log(result.nextAction);
        return;
      }
      console.log(
        `已接入项目 ${result.projectId}${result.projectName ? `（${result.projectName}）` : ''}`,
      );
      console.log(`workspaceId ${result.workspaceId}`);
      console.log(
        `业务工作目录：${resolve(workspaceRootOf(io, raw))}；角色：${str(raw, 'role')}；宿主：${str(raw, 'host') ?? 'codex'}`,
      );
      console.log(
        `定义 revision ${result.definition.revisionId}（digest ${result.definition.digest}）`,
      );
      console.log(`仓库映射 ${result.repositories.length} 条（${result.layoutKind}）`);
      for (const file of result.files) console.log(`已写入 ${file}`);
      console.log(`用户索引 ${result.userIndex}`);
      for (const warning of result.warnings) console.log(`提示：${warning}`);
      console.log(result.verificationText);
      for (const next of result.nextActions) console.log(`下一步：${next}`);
    });
  });

  withIO(
    workspaceCommand
      .command('recover')
      .description('只读检查中断初始化；--apply 仅清理精确匹配且已提交的 pending 记录')
      .option('--root <dir>', '工作区根目录（默认 --dir 或 cwd）')
      .option('--apply', '验证配置、用户索引和计划摘要后清理已提交记录，不消费接入码', false),
  ).action(async (raw: Options, command: Command) => {
    const io = optionsOf(command);
    const result = await runWorkspaceRecover({
      root: workspaceRootOf(io, raw),
      configHome: configHome(str(io, 'config-home')),
      apply: flag(raw, 'apply'),
    });
    if (!['NO_PENDING', 'COMMITTED_PENDING', 'CLEANED'].includes(result.state))
      throw new CliError(
        'WORKSPACE_RECOVERY_BLOCKED',
        '初始化恢复需要处理诊断项；本次没有清理 pending。',
        { exitCode: result.state === 'LOCKED' ? 5 : 6, details: { recovery: result } },
      );
    emitLocal(command, result, () => {
      console.log(`业务工作目录：${resolve(workspaceRootOf(io, raw))}`);
      renderWorkspaceRecovery(result);
    });
  });

  withIO(
    workspaceCommand
      .command('discover')
      .description('只读发现 Git roots / remotes / branch / SHA / dirty（不绑定、不写索引）')
      .option('--root <dir>', '工作区根目录（默认 --dir 或 cwd）')
      .option('--max-depth <n>', '最大发现深度（默认 3）')
      .option('--max-directories <n>', '最多扫描目录数（默认 200）'),
  ).action(async (raw: Options, command: Command) => {
    const io = optionsOf(command);
    const maxDepth = str(raw, 'max-depth') ? Number(str(raw, 'max-depth')) : undefined;
    const maxDirectories = str(raw, 'max-directories')
      ? Number(str(raw, 'max-directories'))
      : undefined;
    const result: WorkspaceDiscoverResult = await runWorkspaceDiscover({
      root: workspaceRootOf(io, raw),
      configHome: configHome(str(io, 'config-home')),
      maxDepth,
      maxDirectories,
    });
    emitLocal(command, result, () => {
      console.log(`工作区状态：${result.state}${result.truncated ? '（扫描已截断）' : ''}`);
      if (!result.gitAvailable) console.log('未检测到 git 可执行文件；仅报告工作区配置状态。');
      if (result.candidates.length === 0) console.log('未发现 Git root。');
      for (const candidate of result.candidates) {
        const flags = [
          candidate.checkoutKind,
          candidate.branch ?? 'detached',
          candidate.head ? candidate.head.slice(0, 12) : 'no-commit',
          candidate.dirty ? 'dirty' : 'clean',
          candidate.insideRoot ? '' : 'root 外',
          candidate.knownWorkspaceId ? `index:${candidate.knownWorkspaceId}` : '',
        ]
          .filter(Boolean)
          .join('  ');
        console.log(`${candidate.relativePath}  ${flags}`);
        for (const remote of candidate.remotes)
          console.log(
            `  ${remote.name}  ${remote.canonicalLocator}${remote.redacted ? '（凭据已脱敏）' : ''}`,
          );
      }
      for (const next of result.nextActions) console.log(`下一步：${next}`);
    });
  });

  withIO(
    workspaceCommand
      .command('bind')
      .description('绑定平台定义中的仓库到本机 checkout（默认预览，--yes 才写入）')
      .requiredOption('--repository <id>', '平台 ProjectRepository UUID')
      .requiredOption('--path <dir>', '仓库 checkout 路径（相对 --root 或 root 内绝对路径）')
      .option('--root <dir>', '工作区根目录（默认 --dir 或 cwd）')
      .option('--offline', '仅用摘要有效的 revision 缓存 + 精确 canonical locator 匹配', false)
      .option('--yes', '确认写入 workspace.json 与用户索引', false),
  ).action(async (raw: Options, command: Command) => {
    const io = optionsOf(command);
    const result: WorkspaceBindResult = await runWorkspaceBind({
      root: workspaceRootOf(io, raw),
      repositoryId: str(raw, 'repository') ?? '',
      path: str(raw, 'path') ?? '',
      offline: flag(raw, 'offline'),
      apply: flag(raw, 'yes'),
      configHome: configHome(str(io, 'config-home')),
      api: str(io, 'api'),
    });
    emitLocal(command, result, () => {
      console.log(
        `${result.applied ? '已绑定' : '绑定预览'} ${result.repository.key} → ${result.repository.path}（remote ${result.repository.remote}）`,
      );
      console.log(`身份状态 ${result.identityStatus}（${result.verificationText}）`);
      console.log(
        `定义 revision ${result.definition.revisionId} 来源 ${result.definition.source}${result.definition.refreshed ? '（已刷新绑定引用）' : ''}`,
      );
      console.log(
        `locator ${result.locator.matchedCanonicalLocator}（${result.locator.remoteName}）`,
      );
      if (!result.applied) {
        console.log('将写入：');
        for (const item of result.wouldWrite) console.log(`  ${item.path}（${item.action}）`);
      }
      for (const warning of result.warnings) console.log(`提示：${warning}`);
      console.log(result.nextAction);
    });
  });

  withIO(
    workspaceCommand
      .command('status')
      .description('本机只读诊断；--online 才做只读服务端比对')
      .option('--root <dir>', '工作区根目录（默认 --dir 或 cwd）')
      .option('--online', '在只读前提下比对平台当前已发布定义', false),
  ).action(async (raw: Options, command: Command) => {
    const io = optionsOf(command);
    const result: WorkspaceStatusReport = await runWorkspaceStatus({
      root: workspaceRootOf(io, raw),
      configHome: configHome(str(io, 'config-home')),
      online: flag(raw, 'online'),
      api: str(io, 'api'),
    });
    emitLocal(command, result, () => {
      console.log(`工作区状态：${result.state}  freshness ${result.freshness}`);
      console.log(`业务工作目录：${resolve(workspaceRootOf(io, raw))}`);
      if (result.roleKey) console.log(`角色：${result.roleKey}`);
      if (result.projectId) console.log(`项目：${result.projectId}`);
      if (result.platform)
        console.log(`平台：${result.platform.origin}${result.platform.apiBasePath}`);
      if (result.definition)
        console.log(
          `定义 revision：${result.definition.revisionId}（digest ${result.definition.digest}）`,
        );
      for (const backup of result.backups) console.log(`v1 备份（不读取）：${backup}`);
      if (result.v1Migration) console.log(`v1 迁移：${result.v1Migration.command}`);
      for (const repository of result.repositories) {
        const detail = repository.isGitRepository
          ? `${repository.checkoutKind ?? ''} ${repository.branch ?? 'detached'} ${repository.head?.slice(0, 12) ?? ''} ${repository.dirty ? 'dirty' : 'clean'}`
          : repository.exists
            ? '非 Git 目录'
            : '路径缺失';
        console.log(
          `${repository.key}  ${repository.path}  ${repository.identityStatus}${repository.reasonCode ? `/${repository.reasonCode}` : ''}  ${detail}`.trim(),
        );
      }
      if (result.online) {
        console.log(
          `online 比对：${result.online.status} 当前 revision ${result.online.currentRevisionId ?? 'NOT_CONFIGURED'}`,
        );
      } else {
        console.log('未执行 online 比对：本输出不宣称服务端在线状态，也不代表 provider 已核验。');
      }
      console.log(result.nextAction);
    });
  });

  withIO(
    workspaceCommand
      .command('migrate')
      .description(
        'v1 → v2 迁移：dry-run / --apply / --inspect / --resolve keep-v2（只归档，不删除）',
      )
      .option('--root <dir>', '工作区根目录（默认 --dir 或 cwd）')
      .option('--dry-run', '列出迁移映射与备份位置（零写入）', false)
      .option('--apply', '备份 v1、原子写 v2、更新用户索引', false)
      .option('--inspect', '只读诊断双配置/journal/摘要（零写入零删除）', false)
      .option('--resolve <mode>', 'keep-v2（显式修复）或 keep-v1（仅指引，不删除）'),
  ).action(async (raw: Options, command: Command) => {
    const io = optionsOf(command);
    const root = workspaceRootOf(io, raw);
    const configHomeValue = configHome(str(io, 'config-home'));
    const resolveMode = str(raw, 'resolve');
    const selected = [
      flag(raw, 'dry-run') ? 'dry-run' : null,
      flag(raw, 'apply') ? 'apply' : null,
      flag(raw, 'inspect') ? 'inspect' : null,
      resolveMode ? 'resolve' : null,
    ].filter((item): item is string => item !== null);
    if (selected.length > 1)
      throw new CliError('VALIDATION_FAILED', '--dry-run/--apply/--inspect/--resolve 只能选一个');
    const mode = selected[0] ?? 'dry-run';
    if (resolveMode && resolveMode !== 'keep-v2' && resolveMode !== 'keep-v1')
      throw new CliError('VALIDATION_FAILED', '--resolve 只能是 keep-v2 或 keep-v1');

    if (mode === 'dry-run') {
      const result = await runMigrationDryRun({ root, configHome: configHomeValue });
      emitLocal(command, result, () => {
        console.log(
          result.alreadyMigrated
            ? `状态 ${result.state}：已迁移，无需写入。`
            : `v1 → v2 迁移计划（状态 ${result.state}，dry-run 零写入）`,
        );
        if (result.plan) {
          console.log(`项目 ${result.plan.projectId}`);
          console.log(`平台 ${result.plan.platform.origin}${result.plan.platform.apiBasePath}`);
          console.log(
            `布局 ${result.plan.layoutKind}  仓库映射 ${result.plan.repositories.length} 条`,
          );
          for (const repository of result.plan.repositories)
            console.log(
              `  ${repository.key} ${repository.projectRepositoryId} path ${repository.path}`,
            );
          console.log(`备份 ${result.backupFile}`);
        }
        for (const item of result.wouldWrite) console.log(`将写入 ${item.path}（${item.action}）`);
        console.log(result.nextAction);
      });
      return;
    }
    if (mode === 'apply') {
      const result = await runMigrationApply({ root, configHome: configHomeValue });
      emitLocal(command, result, () => {
        console.log(
          result.alreadyMigrated
            ? `状态 ${result.state}：已迁移，本次零写入。`
            : `迁移完成：${result.state}（journal ${result.journalPhase}）`,
        );
        if (result.backupFile)
          console.log(
            `v1 备份（不读取）：.workmesh/${result.backupFile.replace(/^\.workmesh\//, '')}`,
          );
        for (const item of result.writes) console.log(`${item.action} ${item.path}`);
        console.log(result.nextAction);
      });
      return;
    }
    if (mode === 'inspect') {
      const result = await runMigrationInspect({ root });
      emitLocal(command, result, () => {
        console.log(`状态 ${result.state}（只读诊断，零写入）`);
        for (const file of [result.files.v1, result.files.v2])
          console.log(
            `${file.label} exists=${file.exists} valid=${file.valid} digest=${file.digest ?? '(none)'}`,
          );
        for (const backup of result.backups) console.log(`v1 备份：${backup}`);
        console.log(
          `journal ${result.journal.phase ?? '(none)'}  项目一致=${String(result.consistency.projectIdsMatch)}  平台一致=${String(result.consistency.platformsMatch)}`,
        );
        console.log(result.nextAction);
      });
      return;
    }
    const result = await runMigrationResolve({
      root,
      configHome: configHomeValue,
      mode: resolveMode === 'keep-v1' ? 'keep-v1' : 'keep-v2',
    });
    emitLocal(command, result, () => {
      console.log(`resolve ${result.resolution} → ${result.state}`);
      for (const item of result.writes) console.log(`${item.action} ${item.path}`);
      if (result.archivedV1To) console.log(`v1 已归档（不读取）：${result.archivedV1To}`);
      console.log(result.nextAction);
    });
  });
  return workspaceCommand;
}
