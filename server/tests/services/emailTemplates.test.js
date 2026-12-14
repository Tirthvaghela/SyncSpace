import { escape } from '../../src/services/email/layout.js';
import {
  alreadyRegisteredEmail, assignmentEmail, dueEmail, invitationEmail, mentionEmail, resetEmail, verificationEmail,
} from '../../src/services/email/messages.js';

// The HTML emails (src/services/email/layout.js and messages.js): every email has a plain-text
// and an HTML version with the same link, and nothing people type can add markup to the HTML.

process.env.CLIENT_URL = 'https://app.example.com/';
const user = { email: 'priyanka@team3.dev', firstName: 'Priyanka' };
const actor = { name: 'Tirth <b>V</b>', firstName: 'Tirth' };
const board = { _id: '64b000000000000000000001', name: 'Sprint "4" <i>core</i>' };
const card = { displayId: 'TND-147', title: 'Rate-limit <script>alert(1)</script>', dueDate: '2026-12-15', priority: 'urgent' };
// Real tags only: escaped text such as "onerror=" inside &lt;img …&gt; is harmless.
const HOSTILE = /<script|<b>V|<i>core|<img /;

const emails = {
  verification: [verificationEmail(user, 'tok-verify'), 'https://app.example.com/verify?token=tok-verify', 'Verify my email'],
  reset: [resetEmail(user, 'tok-reset'), 'https://app.example.com/reset/tok-reset', 'Choose a new password'],
  alreadyRegistered: [alreadyRegisteredEmail(user), 'https://app.example.com/login', 'Log in'],
  invitation: [invitationEmail({ to: 'new@team3.dev', inviter: actor, workspace: { name: 'Team <3>' }, role: 'viewer', token: 'tok-inv' }), 'https://app.example.com/invite/tok-inv', 'Accept the invitation'],
  assignment: [assignmentEmail({ recipient: user, actor, board, card }), 'https://app.example.com/b/64b000000000000000000001/c/TND-147', 'Open the card'],
  mention: [mentionEmail({ recipient: user, actor, board, card, quote: 'Look <img src=x onerror=alert(1)>\nsecond line' }), 'https://app.example.com/b/64b000000000000000000001/c/TND-147', 'Reply on the card'],
  due: [dueEmail({ recipient: user, board, card, text: 'is due tomorrow' }), 'https://app.example.com/b/64b000000000000000000001/c/TND-147', 'Open the card'],
};

describe('email templates', () => {
  test.each(Object.entries(emails))('%s: a text and an HTML version, with the same link as a button', (_, [email, url, label]) => {
    expect(Object.keys(email).sort()).toEqual(['html', 'subject', 'text', 'to']);
    expect(email.text).toContain(url);
    expect(email.html).toMatch(/^<!DOCTYPE html>\n<html lang="en">/);
    expect(email.html).toContain(`<title>${escape(email.subject)}</title>`);
    expect(email.html).toContain(`<a href="${escape(url)}"`);
    expect(email.html).toContain(`>${label}</a>`);
    // Light only, so dark-mode clients don't invert the brand colours into something unreadable.
    expect(email.html).toContain('<meta name="color-scheme" content="light">');
    expect(email.html).not.toMatch(/<script|<img|javascript:/i);
  });

  test.each(Object.entries(emails))("%s: names, titles and quotes are escaped, never markup", (_, [email]) => {
    expect(email.html).not.toMatch(HOSTILE);
  });

  test('what people wrote still reads as written', () => {
    const { html } = emails.mention[0];
    expect(html).toContain('Tirth &lt;b&gt;V&lt;/b&gt;');
    expect(html).toContain('Rate-limit &lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('Sprint &quot;4&quot; &lt;i&gt;core&lt;/i&gt;');
    // The quote keeps its line breaks.
    expect(html).toContain('Look &lt;img src=x onerror=alert(1)&gt;<br>second line');
    expect(emails.invitation[0].html).toContain('Team &lt;3&gt;');
  });

  test('cards show their priority and due date; due today is red, later amber', () => {
    expect(emails.assignment[0].html).toContain('>Urgent</span>');
    expect(emails.assignment[0].html).toContain('>Due Tue 15 Dec</span>');
    const today = dueEmail({ recipient: user, board, card, text: 'is due today' }).html;
    expect(today).toMatch(/background:#FFE4E6;color:#B4232A;[^>]*>Due Tue 15 Dec/);
    expect(emails.due[0].html).toMatch(/background:#FFF1D6;color:#92560A;[^>]*>Due Tue 15 Dec/);
  });

  test('the invitation names the role and what it allows', () => {
    const { html } = emails.invitation[0];
    expect(html).toContain('>Viewer</span>');
    expect(html).toContain('Viewers read the boards shared with them.');
  });

  test('the plain-text versions are unchanged', () => {
    expect(emails.verification[0].text).toBe('Hi Priyanka,\n\nOpen this link to verify your email. It works for 24 hours.\n\nhttps://app.example.com/verify?token=tok-verify\n');
    expect(emails.reset[0].text).toBe('Hi Priyanka,\n\nOpen this link to choose a new password. It works for 60 minutes.\n\nhttps://app.example.com/reset/tok-reset\n\nIf you did not ask for this, ignore this email.\n');
  });

  test('escape covers every character that could open markup or end an attribute', () => {
    expect(escape(`<a href="x" onclick='y'>&</a>`)).toBe('&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
    expect(escape(null)).toBe('');
  });
});
