import { afterEach, describe, expect, it, vi } from 'vitest';
import { isSerializationOrDeadlockConflict, runWithSerializableRetry } from './serializable-retry';

const prismaConflict = { code: 'P2034' };

afterEach(() => vi.useRealTimers());

describe('runWithSerializableRetry', () => {
  it('retries recognized serialization conflicts after 25, 100 and 100 ms', async () => {
    vi.useFakeTimers();
    const run = vi
      .fn()
      .mockRejectedValueOnce(prismaConflict)
      .mockRejectedValueOnce(new Error('SQLSTATE 40001'))
      .mockRejectedValueOnce(new Error('could not serialize access'))
      .mockResolvedValueOnce('committed');

    const result = runWithSerializableRetry(run);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(24);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(99);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(99);
    expect(run).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe('committed');
    expect(run).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['raw deadlock', new Error('SQLSTATE 40P01')],
    ['non-string serialization message', { message: 40001 }],
  ])('lets repositories opt in to retrying %s', async (_, error) => {
    vi.useFakeTimers();
    const run = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce('committed');

    const result = expect(
      runWithSerializableRetry(run, isSerializationOrDeadlockConflict),
    ).resolves.toBe('committed');
    await vi.runAllTimersAsync();

    await result;
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('preserves the fourth conflict for the caller to handle', async () => {
    vi.useFakeTimers();
    const lastError = new Error('SQLSTATE 40001');
    const run = vi
      .fn()
      .mockRejectedValueOnce(prismaConflict)
      .mockRejectedValueOnce(prismaConflict)
      .mockRejectedValueOnce(prismaConflict)
      .mockRejectedValueOnce(lastError);

    const result = expect(runWithSerializableRetry(run)).rejects.toBe(lastError);
    await vi.runAllTimersAsync();

    await result;
    expect(run).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['uniqueness conflict', { code: 'P2002', message: 'Unique constraint failed' }],
    ['business error', new Error('PROJECT_VERSION_CONFLICT')],
    ['raw deadlock', new Error('SQLSTATE 40P01')],
    ['non-string serialization message', { message: 40001 }],
  ])('propagates %s to the caller without retrying', async (_, error) => {
    vi.useFakeTimers();
    const run = vi.fn().mockRejectedValue(error);

    const result = expect(runWithSerializableRetry(run)).rejects.toBe(error);
    await vi.runAllTimersAsync();

    await result;
    expect(run).toHaveBeenCalledOnce();
  });
});
