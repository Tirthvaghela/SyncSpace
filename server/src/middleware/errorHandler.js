// Express recognises error handlers by their four parameters, so keep `next`.
export function errorHandler(err, req, res, next) {
  if (res.headersSent) {
    next(err);
    return;
  }

  const suppliedStatus = err?.status ?? err?.statusCode;
  const status = suppliedStatus >= 400 && suppliedStatus < 600 ? suppliedStatus : 500;

  if (status >= 500) {
    console.error(err);
  }

  let message = err?.message || 'Request failed';
  if (status >= 500) {
    // Internal details are logged but never sent to the client.
    message = 'Internal server error';
  } else if (err.type === 'entity.parse.failed') {
    message = 'Request body is not valid JSON';
  }

  res.status(status).json({ success: false, message });
}
