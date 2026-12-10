export class AppError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    /** Extra fields added to the error response, e.g. remainingAttempts. */
    public details?: Record<string, unknown>,
    /** Extra response headers, e.g. Retry-After. */
    public headers?: Record<string, string>,
  ) {
    super(message);
  }
}

export const badRequest = (code: string, msg: string, details?: Record<string, unknown>) =>
  new AppError(400, code, msg, details);
export const unauthorized = (msg = 'Authentication required') => new AppError(401, 'UNAUTHORIZED', msg);
export const forbidden = (code: string, msg: string) => new AppError(403, code, msg);
export const notFound = (msg: string) => new AppError(404, 'NOT_FOUND', msg);
export const conflict = (code: string, msg: string) => new AppError(409, code, msg);
export const gone = (code: string, msg: string) => new AppError(410, code, msg);
export const unprocessable = (code: string, msg: string) => new AppError(422, code, msg);
export const tooManyRequests = (retryAfterSeconds: number) =>
  new AppError(
    429,
    'RATE_LIMITED',
    `Too many requests. Try again in ${retryAfterSeconds} seconds.`,
    { retryAfterSeconds },
    { 'Retry-After': String(retryAfterSeconds) },
  );
