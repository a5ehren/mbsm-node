import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export class HttpError extends Error {
  readonly status: ContentfulStatusCode;
  readonly code: string;

  constructor(status: ContentfulStatusCode, code: string, message?: string) {
    super(message ?? code);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

interface ZodHookResult {
  success: boolean;
  error?: {
    issues: Array<{ message: string }>;
  };
}

export function zodErrorHook(result: ZodHookResult, c: Context): Response | void {
  if (!result.success) {
    return c.json(
      {
        error: result.error?.issues[0]?.message ?? "Invalid request payload",
        code: "VALIDATION_ERROR",
      },
      400,
    );
  }
}
