/** A caller mistake that is safe to report verbatim. */
export class InvalidParams extends Error {}

/** A local attachment operation that failed for a reason safe to report verbatim. */
export class AttachmentError extends Error {}
