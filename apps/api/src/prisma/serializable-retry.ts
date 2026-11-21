const RETRY_DELAYS_MS = [25, 100, 100];
const SERIALIZATION_FAILURE = /40001|could not serialize/;

type TransactionError = { code?: unknown; message?: unknown };

export function isSerializableTransactionConflict(error: unknown): boolean {
  const failure = error as TransactionError | null;
  if (failure?.code === 'P2034') return true;
  const message = failure?.message;
  return typeof message === 'string' && SERIALIZATION_FAILURE.test(message);
}

export function isSerializationOrDeadlockConflict(error: unknown): boolean {
  const failure = error as TransactionError | null;
  if (failure?.code === 'P2034') return true;
  const message = String(failure?.message ?? '');
  return SERIALIZATION_FAILURE.test(message) || message.includes('40P01');
}

export async function runWithSerializableRetry<T>(
  run: () => Promise<T>,
  shouldRetry = isSerializableTransactionConflict,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      const delayMs = RETRY_DELAYS_MS[attempt];
      if (!shouldRetry(error) || delayMs === undefined) throw error;
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
  }
}
