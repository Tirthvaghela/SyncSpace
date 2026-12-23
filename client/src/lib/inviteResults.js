// POST /workspace/invites answers { sent, invitations: [{ email, role, status, expiresAt? }] }, one
// result per address, status one of these. Only "invited" means a new invitation was created and
// its email handed over; nothing was sent for the others.
export const INVITE_STATUS_TEXT = {
  invited: 'Invited',
  already_invited: 'Already invited, no new email sent',
  already_member: 'Already a member',
  failed: "Couldn't send the email",
};

