import { Membership, Notification, User } from '../models/index.js';
import { publishNotifications } from '../realtime/publish.js';
import { workspaceAccess } from './boardService.js';
import { allOrNothing } from './cardService.js';

/**
 * POST /api/access-requests: tells the owners of the person's active workspace that they asked
 * for access to `page`, as the mock does (client/src/mocks/handlers/workspaces.js): a `role`
 * notification "asked for access to <page>" about no board, to every owner but the person asking,
 * and only to owners whose in-app preference for role notifications is on. Nothing else is
 * stored: there is no request to review, approve or refuse. Someone without a workspace is 403
 * "Join a workspace first." Resolves with null.
 */
export async function requestAccess(user, { page }) {
  const { workspaceId } = await workspaceAccess(user);
  const owners = await Membership.find({ workspace: workspaceId, role: 'owner', user: { $ne: user._id } }, { user: 1 }).sort({ createdAt: 1, _id: 1 });
  if (!owners.length) return null;
  const people = await User.find({ _id: { $in: owners.map((m) => m.user) } }, { notificationPreferences: 1 });
  const wants = new Set(people.filter((p) => p.notificationPreferences?.role?.inApp !== false).map((p) => String(p._id)));
  const recipients = owners.map((m) => m.user).filter((id) => wants.has(String(id)));
  if (!recipients.length) return null;

  // One notification per owner, all or nothing (removed again if a later one fails).
  const notes = await allOrNothing(async (session, done) => {
    const written = [];
    for (const recipient of recipients) {
      const [note] = await Notification.create([{ recipient, type: 'role', actor: user._id, text: `asked for access to ${page}` }], { session });
      written.push(note);
      done.notes = written.map((n) => n._id);
    }
    return written;
  }, async () => {});
  // To each owner's user room, once written; waited for (it never throws), so the events have
  // gone out before the response, as for every other notification.
  await publishNotifications(notes);
  return null;
}
