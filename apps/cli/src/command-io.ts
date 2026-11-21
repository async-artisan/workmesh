import type { Command } from 'commander';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

export type Options = Record<string, unknown>;

/**
 * commander 12 把 `--credential-store` 存成 `credentialStore`，只认 camelCase。
 * 这里统一按 kebab 键读，再回退到 camelCase，避免多词参数被静默忽略。
 */
export function readOption(options: Options, key: string): unknown {
  const direct = options[key];
  if (direct !== undefined) return direct;
  return options[key.replace(/-([a-z])/g, (_, char: string) => char.toUpperCase())];
}

export function str(options: Options, key: string): string | undefined {
  const value = readOption(options, key);
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function flag(options: Options, key: string): boolean {
  return readOption(options, key) === true;
}

/** 每个叶子命令都带同一组 I/O 选项，避免全局/局部同名选项的覆盖歧义。 */
export function withIO(command: Command): Command {
  return command
    .option('--json', 'machine readable output', false)
    .option('--dir <dir>', '业务工作目录（默认当前目录）')
    .option('--config-home <dir>', 'absolute user config root (default ~/.workmesh)')
    .option('--api <base>', 'platform base ending in /api/v1 (defaults to workspace config)');
}

export function optionsOf(command: Command): Options {
  return command.opts() as Options;
}

export function jsonMode(command: Command): boolean {
  return flag(optionsOf(command), 'json');
}

export function emit(command: Command, data: unknown, requestId: string, render: () => void): void {
  if (jsonMode(command)) {
    console.log(JSON.stringify({ data, meta: { requestId } }, null, 2));
    return;
  }
  render();
}

export function emitLocal(command: Command, data: unknown, render: () => void): void {
  emit(command, data, randomUUID(), render);
}

export function workspaceDirOf(options: Options): string {
  return resolve(str(options, 'dir') ?? process.cwd());
}
