/**
 * Cross-subsystem error classes. Each subsystem should compose (not extend)
 * these — typed errors at boundaries let callers branch on instanceof
 * checks without knowing the concrete failure mode.
 *
 * @package   AgentForge
 */

export class ForbiddenError extends Error {
  public override readonly name = 'ForbiddenError';
  public readonly code = 'FORBIDDEN';

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

export class NotFoundError extends Error {
  public override readonly name = 'NotFoundError';
  public readonly code = 'NOT_FOUND';

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

export class UpstreamError extends Error {
  public override readonly name = 'UpstreamError';
  public readonly code = 'UPSTREAM';

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

export class VerificationError extends Error {
  public override readonly name = 'VerificationError';
  public readonly code = 'VERIFICATION_FAILED';

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

export class ToolError extends Error {
  public override readonly name = 'ToolError';
  public readonly code = 'TOOL_ERROR';

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}
