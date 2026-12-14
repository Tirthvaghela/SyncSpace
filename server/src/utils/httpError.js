// An error the client may see: its status, message and optional `data` reach the response.
// Unexpected errors have no `expose`, so the error handler hides their details.
export class HttpError extends Error {
  constructor(status, message, data) {
    super(message);
    this.status = status;
    this.expose = true;
    if (data !== undefined) this.data = data;
  }
}
