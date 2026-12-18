export type UploadErrorCode = 'INVALID' | 'NOT_FOUND' | 'FORBIDDEN' | 'CONFLICT' | 'QUOTA' | 'UNAVAILABLE';

export class UploadError extends Error {
  constructor(public readonly code: UploadErrorCode, message: string) {
    super(message);
    this.name = 'UploadError';
  }
}

export const uploadErrorResponse = (error: unknown): { status: number; message: string } => {
  if (error instanceof UploadError) {
    const statuses = { INVALID: 400, NOT_FOUND: 404, FORBIDDEN: 403, CONFLICT: 409, QUOTA: 413, UNAVAILABLE: 503 };
    return { status: statuses[error.code], message: error.message };
  }
  const details = error as { code?: unknown; name?: unknown; $metadata?: { httpStatusCode?: number } } | null;
  const code = details?.code;
  const upstreamStatus = details?.$metadata?.httpStatusCode;
  if (details?.name === 'NoSuchUpload') return { status: 409, message: 'The multipart upload expired or is no longer available. Start the upload again.' };
  if ((typeof upstreamStatus === 'number' && upstreamStatus >= 500)
    || (typeof upstreamStatus === 'number' && upstreamStatus === 429)
    || (code === 4 || code === 8 || code === 10 || code === 14)
    || (typeof code === 'string' && (/^(5\d\d|4|8|10|14|aborted|unavailable|deadline-exceeded|resource-exhausted|ECONN|EAI_)/i.test(code)))
    || (typeof details?.name === 'string' && /^(ServiceUnavailable|TimeoutError|NetworkingError|AbortError)$/.test(details.name))) {
    return { status: 503, message: 'Upload storage is temporarily unavailable.' };
  }
  return { status: 500, message: 'The upload could not be completed.' };
};
