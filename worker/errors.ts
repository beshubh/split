import type { Expense } from "../shared/api";

export class ApiError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 429 | 500 | 503,
    readonly code: string,
    message: string,
    readonly current?: Expense | null,
  ) {
    super(message);
  }
}

export const notFound = (what = "not found") => new ApiError(404, "not_found", what);
export const badRequest = (msg: string) => new ApiError(400, "invalid", msg);
