import { requestAccess } from '../services/accessRequestService.js';
import { readAccessRequest } from '../validators/accessRequest.js';

// POST /api/access-requests: 200 with null, as the mock answers.
export async function postAccessRequest(req, res) {
  res.json({ success: true, message: 'OK', data: await requestAccess(req.user, readAccessRequest(req.body)) });
}
