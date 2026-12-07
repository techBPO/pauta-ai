export type ApiErrorCode =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "stale_revision"
  | "last_owner_protected"
  | "meeting_deleted"
  | "validation_error"
  | "refresh_token_reused"
  | "refresh_already_rotated"
  | "internal_error";

export interface ApiErrorEnvelope {
  error: {
    code: ApiErrorCode | string;
    message: string;
    details?: unknown;
  };
}

export interface PaginatedResponse<T> {
  items: T[];
  nextCursor: string | null;
}

export function createApiError(
  code: ApiErrorCode | string,
  message: string,
  details?: unknown,
): ApiErrorEnvelope {
  return {
    error: {
      code,
      message,
      ...(details !== undefined ? { details } : {}),
    },
  };
}
