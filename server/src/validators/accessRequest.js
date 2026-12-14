// The body of POST /api/access-requests, `{ page }`, from the frontend's ForbiddenPage
// ("Ask for access"). Read exactly as the mock reads it (client/src/mocks/handlers/workspaces.js
// and shared.js, clean): any value becomes a string (null and undefined become ""), is trimmed
// and cut to 40 characters. An empty page is allowed and other fields are ignored, as in the
// mock, so this never refuses anything.
export const MAX_PAGE_LENGTH = 40;

export function readAccessRequest(body) {
  return { page: String(body?.page ?? '').trim().slice(0, MAX_PAGE_LENGTH) };
}
