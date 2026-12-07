export type KernelMutexEndpoint =
  | { kind: "ipc"; path: string }
  | { kind: "tcp"; host: string; port: number };

export interface KernelMutexOptions {
  timeoutMs?: number;
  retryMs?: number;
  platform?: NodeJS.Platform;
}

export function resolveKernelMutexEndpoint(
  key: string,
  platform?: NodeJS.Platform,
): KernelMutexEndpoint;

export function withKernelMutex<T>(
  key: string,
  fn: () => Promise<T>,
  options?: KernelMutexOptions,
): Promise<T>;
