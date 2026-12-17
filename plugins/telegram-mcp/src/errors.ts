export type StructuredErrorScope = "host" | "stream" | "subscription" | "protocol";

export type StructuredErrorCode =
  | "GET_UPDATES_CONFLICT"
  | "AUTHENTICATION_FAILED"
  | "PERMISSION_DENIED"
  | "INVALID_ARGUMENTS"
  | "INVALID_CURSOR"
  | "CURSOR_EXPIRED"
  | "UNSUPPORTED_CONTRACT_VERSION"
  | "IDENTITY_UNAVAILABLE"
  | "UPSTREAM_UNAVAILABLE"
  | "RATE_LIMITED";

export interface StructuredErrorData {
  schemaVersion: 1;
  code: StructuredErrorCode;
  scope: StructuredErrorScope;
  retryable: boolean;
  retryAfterMs?: number;
}

/** A caller mistake that is safe to report verbatim. */
export class InvalidParams extends Error {}

/** A local attachment operation that failed for a reason safe to report verbatim. */
export class AttachmentError extends Error {}

/** A contract v1 structured JSON-RPC error with sanitized, closed error.data. */
export class StructuredRpcError extends Error {
  readonly data: StructuredErrorData;

  constructor(
    readonly rpcCode: number,
    message: string,
    code: StructuredErrorCode,
    scope: StructuredErrorScope,
    retryable: boolean,
    retryAfterMs?: number,
  ) {
    super(message);
    this.data = {
      schemaVersion: 1,
      code,
      scope,
      retryable,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    };
  }
}
