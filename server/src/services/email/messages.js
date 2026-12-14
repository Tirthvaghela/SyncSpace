import { button, cardBox, layout, note, paragraph, pill, quote, rich, secondary } from './layout.js';

// Every email has a plain-text version (`text`) and an HTML one (`html`, layout.js, in the app's
// style); both say the same thing. Subjects and texts are unchanged from the text-only emails.

// CLIENT_URL as configured, scheme, host and any base path kept, without trailing slashes, so
// "https://app.example.com/" never makes "https://app.example.com//invite/…".
export const link = (path) => `${String(process.env.CLIENT_URL ?? '').replace(/\/+$/, '')}${path}`;

export const verificationEmail = (user, token) => {
  const subject = 'Verify your SyncSpace email';
  const url = link(`/verify?token=${token}`);
  return {
    to: user.email,
    subject,
    text: `Hi ${user.firstName},\n\nOpen this link to verify your email. It works for 24 hours.\n\n${url}\n`,
    html: layout({
      subject, preheader: 'One click and your account is ready.', eyebrow: 'Welcome to SyncSpace', title: 'Verify your', accent: 'email',
      body: paragraph(`Hi ${user.firstName}, thanks for signing up. Confirm this is your email address and you're in.`)
        + button('Verify my email', url) + note('This link works for 24 hours. If you didn\'t sign up for SyncSpace, you can ignore this email.'),
      footer: 'You received this because this address was used to sign up for SyncSpace.',
    }),
  };
};

export const resetEmail = (user, token) => {
  const subject = 'Reset your SyncSpace password';
  const url = link(`/reset/${token}`);
  return {
    to: user.email,
    subject,
    text: `Hi ${user.firstName},\n\nOpen this link to choose a new password. It works for 60 minutes.\n\n${url}\n\nIf you did not ask for this, ignore this email.\n`,
    html: layout({
      subject, preheader: 'Choose a new password. The link works for 60 minutes.', eyebrow: 'Password reset', title: 'Choose a new', accent: 'password',
      body: paragraph(`Hi ${user.firstName}, someone asked to reset the password for your SyncSpace account.`)
        + button('Choose a new password', url)
        + note('This link works for 60 minutes and only once. If you didn\'t ask for this, ignore this email: your password stays as it is.'),
      footer: 'You received this because a password reset was requested for this address.',
    }),
  };
};

// Sent instead of a second account, so sign-up does not reveal which emails are taken.
export const alreadyRegisteredEmail = (user) => {
  const subject = 'You already have a SyncSpace account';
  return {
    to: user.email,
    subject,
    text: `Hi ${user.firstName},\n\nSomeone tried to sign up with this email, but you already have an account. Log in at ${link('/login')}, or reset your password at ${link('/forgot')}.\n`,
    html: layout({
      subject, preheader: 'Someone tried to sign up with this email.', eyebrow: 'Sign-up attempt', title: 'You already have', accent: 'an account',
      body: paragraph(`Hi ${user.firstName}, someone tried to sign up for SyncSpace with this email, but it already has an account.`)
        + button('Log in', link('/login')) + secondary('Forgot your password? Reset it', link('/forgot'))
        + note('If this wasn\'t you, nothing has changed and there is nothing to do.'),
      footer: 'You received this because someone tried to sign up with this address.',
    }),
  };
};

// ---------- notification emails (src/services/notificationEmail.js) ----------
// Plain text, with names, titles and quotes written by people: kept to one line in the subject,
// and the quote shortened. They link to the card only; no token is ever part of the link.

const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim();
const QUOTE_LIMIT = 500;
const shortQuote = (text) => {
  const quote = String(text ?? '').trim();
  return quote.length > QUOTE_LIMIT ? `${quote.slice(0, QUOTE_LIMIT - 1).trimEnd()}…` : quote;
};
const cardLink = (board, card) => link(`/b/${board._id}/c/${encodeURIComponent(card.displayId)}`);
const SETTINGS_HINT = 'You can turn these emails off in SyncSpace, under Inbox → Notify me.';
const PRIORITY = { urgent: ['Urgent', 'red'], high: ['High', 'amber'], medium: ['Medium', 'violet'], low: ['Low', 'neutral'] };
const priorityPill = (card) => (PRIORITY[card.priority] ? pill(PRIORITY[card.priority][0], PRIORITY[card.priority][1]) : null);
const dueLabel = (date) => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const cardOf = (board, card, extra = []) => cardBox({ id: card.displayId, title: oneLine(card.title), board: oneLine(board.name), pills: [...extra, priorityPill(card)].filter(Boolean) });

export const assignmentEmail = ({ recipient, actor, board, card }) => {
  const subject = oneLine(`${actor.name} assigned you ${card.displayId} on SyncSpace`);
  return {
    to: recipient.email,
    subject,
    text: `Hi ${recipient.firstName},\n\n${actor.name} assigned you ${card.displayId}, "${oneLine(card.title)}", on the board ${oneLine(board.name)}.\n\nOpen the card:\n${cardLink(board, card)}\n\n${SETTINGS_HINT}\n`,
    html: layout({
      subject, preheader: `${oneLine(actor.name)} assigned you "${oneLine(card.title)}".`, eyebrow: 'Assigned to you', title: 'A new card for', accent: 'you',
      body: rich([`Hi ${recipient.firstName}, `, { strong: oneLine(actor.name) }, ' assigned you this card:'])
        + cardOf(board, card, card.dueDate ? [pill(`Due ${dueLabel(card.dueDate)}`, 'neutral')] : [])
        + button('Open the card', cardLink(board, card)),
      footer: SETTINGS_HINT,
    }),
  };
};

export const mentionEmail = ({ recipient, actor, board, card, quote: words }) => {
  const subject = oneLine(`${actor.name} mentioned you on ${card.displayId} on SyncSpace`);
  return {
    to: recipient.email,
    subject,
    text: `Hi ${recipient.firstName},\n\n${actor.name} mentioned you in a comment on ${card.displayId}, "${oneLine(card.title)}", on the board ${oneLine(board.name)}:\n\n${shortQuote(words).split('\n').map((line) => `> ${line}`).join('\n')}\n\nOpen the card:\n${cardLink(board, card)}\n\n${SETTINGS_HINT}\n`,
    html: layout({
      subject, preheader: oneLine(shortQuote(words)).slice(0, 120), eyebrow: 'New mention', title: `${oneLine(actor.firstName ?? actor.name)} mentioned`, accent: 'you',
      body: rich([`Hi ${recipient.firstName}, `, { strong: oneLine(actor.name) }, ' mentioned you in a comment:'])
        + quote(oneLine(actor.name), shortQuote(words)) + cardOf(board, card)
        + button('Reply on the card', cardLink(board, card)),
      footer: SETTINGS_HINT,
    }),
  };
};

// A due-date reminder (src/services/dueReminderService.js). `text` is the notification's own,
// such as "is due tomorrow", so the email and the inbox say the same.
export const dueEmail = ({ recipient, board, card, text }) => {
  const subject = oneLine(`${card.displayId} ${text} on SyncSpace`);
  // "is due today" reads as "Due today"; today is urgent, later is a heads-up.
  const when = text.replace(/^is /, '');
  return {
    to: recipient.email,
    subject,
    text: `Hi ${recipient.firstName},\n\n${card.displayId}, "${oneLine(card.title)}", on the board ${oneLine(board.name)}, ${text} (${card.dueDate}).\n\nOpen the card:\n${cardLink(board, card)}\n\n${SETTINGS_HINT}\n`,
    html: layout({
      subject, preheader: `"${oneLine(card.title)}" ${text}.`, eyebrow: 'Due date reminder', title: card.displayId, accent: when,
      body: paragraph(`Hi ${recipient.firstName}, a card assigned to you ${text}:`)
        + cardOf(board, card, [pill(`Due ${dueLabel(card.dueDate)}`, text === 'is due today' ? 'red' : 'amber')])
        + button('Open the card', cardLink(board, card)),
      footer: SETTINGS_HINT,
    }),
  };
};

const ROLE_NAMES = { admin: 'an Admin', member: 'a Member', viewer: 'a Viewer' };

// The link carries the only copy of the token; the database keeps its hash.
// "7 days" matches INVITATION_TTL_MS in src/services/invitationService.js.
const ROLE_HINTS = {
  admin: 'Admins manage members, roles and boards, and work on every board.',
  member: 'Members create boards and cards, comment and write notes.',
  viewer: 'Viewers read the boards shared with them.',
};
export const invitationEmail = ({ to, inviter, workspace, role, token }) => {
  const subject = `${inviter.name} invited you to ${workspace.name} on SyncSpace`;
  const url = link(`/invite/${token}`);
  const roleName = ROLE_NAMES[role].replace(/^an? /, '');
  return {
    to,
    subject,
    text: `Hi,\n\n${inviter.name} invited you to join ${workspace.name} on SyncSpace as ${ROLE_NAMES[role]}.\n\nOpen this link to accept. It works for 7 days.\n\n${url}\n\nIf you weren't expecting this, you can ignore this email.\n`,
    html: layout({
      subject, preheader: `Join ${oneLine(workspace.name)} on SyncSpace as ${ROLE_NAMES[role]}.`, eyebrow: "You're invited", title: 'Join', accent: oneLine(workspace.name),
      body: rich(['Hi, ', { strong: oneLine(inviter.name) }, ' invited you to join ', { strong: oneLine(workspace.name) }, ' on SyncSpace.'])
        + `<p style="margin:0 0 16px;">${pill(roleName, 'violet')}</p>` + paragraph(ROLE_HINTS[role])
        + button('Accept the invitation', url)
        + note('This invitation works for 7 days. If you weren\'t expecting it, you can ignore this email.'),
      footer: 'You received this because someone invited this address to a SyncSpace workspace.',
    }),
  };
};
