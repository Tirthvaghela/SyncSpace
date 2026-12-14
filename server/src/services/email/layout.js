// The HTML side of every SyncSpace email, in the app's own style (client/src/styles/tokens.css):
// the canvas background, a white panel, the dark "S" logo, a condensed uppercase heading with one
// word in the violet serif accent, and pill buttons. Each email also has a plain-text version
// (messages.js), sent alongside, for clients that show text only.
//
// Built for email clients, not browsers: tables for layout, inline styles, no scripts, no
// external images (the logo is text), web fonts only as an extra with safe fallbacks.
// Everything that comes from people (names, titles, quotes, workspace and board names) is
// escaped here, so nothing they type can add markup or links to an email.

const C = {
  canvas: '#E6E9F5', surface: '#FFFFFF', soft: '#F7F8FC', line: '#DCE0EE',
  ink: '#0B1020', text2: '#3A4262', muted: '#4B5373',
  primary: '#7C5CFF', solid: '#7050F8', primaryInk: '#4B32C3', primaryTint: '#EFEBFF',
  accent: '#FFB547', accentTint: '#FFF1D6', warn: '#92560A',
  danger: '#B4232A', dangerTint: '#FFE4E6',
};
const SANS = "Archivo, 'Helvetica Neue', Helvetica, Arial, sans-serif";
const DISPLAY = "Archivo, 'Arial Narrow', 'Helvetica Neue', Arial, sans-serif";
const SERIF = "'Instrument Serif', Georgia, 'Times New Roman', serif";
const MONO = "'IBM Plex Mono', Menlo, Consolas, monospace";

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
/** Text made safe to put inside HTML, as text or as an attribute value. */
export const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ESCAPES[ch]);

// Pieces of an email body. Each takes plain text (escaped here) unless it says otherwise.

export const paragraph = (text) => `<p style="margin:0 0 16px;font-family:${SANS};font-size:15px;line-height:1.6;color:${C.text2};">${escape(text)}</p>`;

/** A paragraph with some words in bold: `parts` is a list of strings and `{ strong: text }`. */
export const rich = (parts) => `<p style="margin:0 0 16px;font-family:${SANS};font-size:15px;line-height:1.6;color:${C.text2};">${parts
  .map((part) => (typeof part === 'string' ? escape(part) : `<strong style="color:${C.ink};font-weight:700;">${escape(part.strong)}</strong>`)).join('')}</p>`;

/** The main action: a pill button, and the address written out for clients that block buttons. */
export const button = (label, href) => `
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 20px;">
  <tr><td style="border-radius:999px;background:${C.solid};">
    <a href="${escape(href)}" style="display:inline-block;padding:14px 28px;border-radius:999px;font-family:${SANS};font-size:15px;font-weight:700;color:#FFFFFF;text-decoration:none;">${escape(label)}</a>
  </td></tr>
</table>
<p style="margin:0 0 20px;font-family:${SANS};font-size:12px;line-height:1.5;color:${C.muted};">Button not working? Paste this link into your browser:<br><a href="${escape(href)}" style="font-family:${MONO};font-size:12px;color:${C.primaryInk};word-break:break-all;">${escape(href)}</a></p>`;

/** A quieter link, for a second choice. */
export const secondary = (label, href) => `<p style="margin:0 0 16px;font-family:${SANS};font-size:14px;line-height:1.5;"><a href="${escape(href)}" style="font-weight:700;color:${C.primaryInk};">${escape(label)}</a></p>`;

const PILL = {
  neutral: [C.canvas, C.text2], violet: [C.primaryTint, C.primaryInk], amber: [C.accentTint, C.warn], red: [C.dangerTint, C.danger],
};
/** A small rounded label, as on the board ("Due tomorrow", "Member"). */
export const pill = (text, tone = 'neutral') => {
  const [bg, fg] = PILL[tone];
  return `<span style="display:inline-block;padding:3px 10px;border-radius:999px;background:${bg};color:${fg};font-family:${SANS};font-size:12px;font-weight:700;line-height:18px;">${escape(text)}</span>`;
};

/** A card as it looks on the board: its id, title, board, and optional pills (HTML from `pill`). */
export const cardBox = ({ id, title, board, pills = [] }) => `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 20px;border:1px solid ${C.line};border-radius:18px;background:${C.soft};">
  <tr><td style="padding:16px 18px;">
    <div style="font-family:${MONO};font-size:12px;letter-spacing:.06em;color:${C.muted};">${escape(id)}</div>
    <div style="margin:4px 0 6px;font-family:${SANS};font-size:16px;font-weight:700;line-height:1.35;color:${C.ink};">${escape(title)}</div>
    <div style="font-family:${SANS};font-size:13px;color:${C.muted};">on ${escape(board)}</div>
    ${pills.length ? `<div style="margin-top:10px;">${pills.join('&nbsp;')}</div>` : ''}
  </td></tr>
</table>`;

/** Someone's words, as a comment bubble: escaped, line breaks kept. */
export const quote = (author, text) => `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 16px;">
  <tr><td style="padding:14px 18px;border-radius:4px 18px 18px 18px;background:${C.primaryTint};border-left:3px solid ${C.primary};">
    <div style="margin-bottom:4px;font-family:${SANS};font-size:13px;font-weight:700;color:${C.ink};">${escape(author)}</div>
    <div style="font-family:${SANS};font-size:15px;line-height:1.55;color:${C.text2};">${escape(text).replace(/\n/g, '<br>')}</div>
  </td></tr>
</table>`;

/** A soft note under the action: how long a link works, or what to do if it wasn't you. */
export const note = (text) => `<p style="margin:0 0 12px;padding:12px 16px;border-radius:14px;background:${C.canvas};font-family:${SANS};font-size:13px;line-height:1.5;color:${C.text2};">${escape(text)}</p>`;

/**
 * The whole email.
 * - `preheader`: the line inboxes show after the subject.
 * - `eyebrow`: the small mono label over the heading.
 * - `title` and `accent`: the heading, with `accent` in the violet serif (as page titles in the app).
 * - `body`: HTML from the pieces above.
 * - `footer`: why this email was sent.
 */
export function layout({ subject, preheader, eyebrow, title, accent, body, footer }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${escape(subject)}</title>
<link href="https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@62..125,500..800&amp;family=IBM+Plex+Mono:wght@500&amp;family=Instrument+Serif:ital@0;1&amp;display=swap" rel="stylesheet">
<style>
  body { margin:0; padding:0; }
  a { color:${C.primaryInk}; }
  @media (max-width: 600px) {
    .panel { padding:28px 22px !important; border-radius:24px !important; }
    .title { font-size:34px !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background:${C.canvas};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:${C.canvas};">${escape(preheader)}&#8199;&#65279;&#847;&#8199;&#65279;&#847;&#8199;&#65279;&#847;</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.canvas};">
  <tr><td align="center" style="padding:32px 12px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;">
      <tr><td style="padding:0 8px 18px;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
          <td style="width:34px;height:34px;border-radius:11px;background:${C.ink};text-align:center;vertical-align:middle;font-family:${DISPLAY};font-size:16px;font-weight:800;color:${C.accent};">S</td>
          <td style="padding-left:10px;font-family:${DISPLAY};font-size:22px;font-weight:800;font-stretch:62%;letter-spacing:.01em;text-transform:uppercase;color:${C.ink};">SyncSpace</td>
        </tr></table>
      </td></tr>
      <tr><td class="panel" style="padding:36px 36px 28px;border-radius:32px;background:${C.surface};box-shadow:0 12px 32px rgba(75,50,195,.08);">
        <div style="margin:0 0 10px;font-family:${MONO};font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:${C.muted};">${escape(eyebrow)}</div>
        <h1 class="title" style="margin:0 0 22px;font-family:${DISPLAY};font-size:42px;font-weight:800;font-stretch:62%;line-height:.95;text-transform:uppercase;color:${C.ink};">${escape(title)}${accent ? ` <span style="font-family:${SERIF};font-style:italic;font-weight:400;font-stretch:normal;text-transform:none;color:${C.solid};">${escape(accent)}</span>` : ''}</h1>
        ${body}
      </td></tr>
      <tr><td style="padding:20px 24px 8px;font-family:${SANS};font-size:12px;line-height:1.6;color:${C.muted};text-align:center;">
        ${escape(footer)}<br>SyncSpace · Plan it. Write it. Together, live.
      </td></tr>
    </table>
  </td></tr>
</table>
</body>
</html>`;
}
