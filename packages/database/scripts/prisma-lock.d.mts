export type KernelMutexEndpoint =
  | { kind: "ipc"; path: string }
  | { kind: "tcp"; host: string; port: number };

export interface KernelMutexHandle {
  close(cb?: () => void): void;
}

export interface KernelMutexOptions {
  timeoutMs?: number;
  retryMs?: number;
  platform?: NodeJS.Platform;
  maxTcpPortAttempts?: number;
  listen?: (endpoint: KernelMutexEndpoint) => Promise<KernelMutexHandle>;
}

export function resolveKernelMutexEndpoint(
  key: string,
  platform?: NodeJS.Platform,
  tcpAttempt?: number,
): KernelMutexEndpoint;

export function withKernelMutex<T>(
  key: string,
  fn: () => Promise<T>,
  options?: KernelMutexOptions,
): Promise<T>;
