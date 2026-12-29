import type { ErrorRequestHandler, RequestHandler } from 'express';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fields?: Record<string, string>,
  ) {
    super(message);
  }
}

export function validationError(fields: Record<string, string>) {
  return new ApiError(400, 'VALIDATION_ERROR', 'Check the highlighted fields.', fields);
}

export const apiNotFound: RequestHandler = (_request, _response, next) => {
  next(new ApiError(404, 'NOT_FOUND', 'Route not found.'));
};

export const apiErrorHandler: ErrorRequestHandler = (error, _request, response, next) => {
  if (response.headersSent) {
    next(error);
    return;
  }

  let failure: ApiError;
  if (error instanceof ApiError) {
    failure = error;
  } else if (error?.type === 'encoding.unsupported' || error?.type === 'charset.unsupported') {
    failure = new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Use application/json for request bodies.');
  } else if (error?.type === 'entity.too.large') {
    failure = validationError({ body: 'Request body is too large.' });
  } else if (error?.type === 'entity.parse.failed' || error?.type === 'request.size.invalid' || error?.type === 'request.aborted') {
    failure = new ApiError(400, 'INVALID_JSON', 'Request body must contain valid JSON.');
  } else if (error?.status === 400 && error instanceof URIError) {
    failure = validationError({ id: 'Expected a UUID.' });
  } else {
    failure = new ApiError(500, 'INTERNAL_ERROR', 'An unexpected error occurred.');
  }

  response.status(failure.status).json({
    error: { code: failure.code, message: failure.message, fields: failure.fields },
  });
};
