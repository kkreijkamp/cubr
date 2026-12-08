import { escapeHtml, page, type Email } from '../mail.js';

// ---------------------------------------------------------------------------------------------
// Emails to an admin's own address about the backoffice (routes/admin.ts): each new session, each
// two-factor setup, and the backoffice refusing after too many wrong attempts, so a session that
// wasn't theirs (or someone trying) doesn't go unnoticed. Pure, unit-tested.
// ---------------------------------------------------------------------------------------------

export type AdminNoticeKind = 'session' | 'two-factor' | 'locked';

const SUBJECTS: Record<AdminNoticeKind, string> = {
  session: 'The cubr backoffice was opened',
  'two-factor': 'Two-factor sign-in was set up for the cubr backoffice',
  locked: 'Wrong passwords or codes for the cubr backoffice',
};

export function adminNotice(o: { username: string; kind: AdminNoticeKind; ip: string; at: Date; userAgent?: string }): Email {
  const subject = SUBJECTS[o.kind];
  const what = {
    session: `The cubr backoffice was opened with your account (${o.username}).`,
    'two-factor': `An authenticator app was set up for opening the cubr backoffice with your account (${o.username}).`,
    locked: `Someone signed in as ${o.username} gave the wrong password or code for the cubr backoffice too many times, so it refuses for 15 minutes.`,
  }[o.kind];
  const when = `When: ${o.at.toISOString().replace('T', ' ').slice(0, 19)} UTC. From: ${o.ip}${o.userAgent ? `, ${o.userAgent.slice(0, 160)}` : ''}.`;
  const back =
    "If this wasn't you, change your password now (every session ends with it, the backoffice's too), and take the account out of ADMIN_USER_IDS on the server until you know what happened.";
  const text = [`Hi ${o.username},`, '', what, when, '', back, '', '- cubr'].join('\n');
  const html = page({ title: subject, paragraphs: [`Hi ${escapeHtml(o.username)},`, escapeHtml(what), escapeHtml(when), escapeHtml(back)] });
  return { subject, text, html };
}
