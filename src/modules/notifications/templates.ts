import type { TransactionalEmail } from './plunk.js';

type Content =
  | { kind: 'ACCOUNT_INVITATION'; url: string; expiresAt: Date }
  | { kind: 'VOUCHER_ISSUED' | 'VOUCHER_RESENT'; code: string; plan: string; awaitingReview: boolean }
  | { kind: 'PURCHASE_REJECTED' | 'VOUCHER_REVOKED'; plan: string; reason: string }
  | { kind: 'SESSION_ACTIVATED'; plan: string; startedAt: Date; accessEndsAt: Date; expiresAt: Date | null };

const htmlEntities: Record<string, string> = {
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
};
export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => htmlEntities[char]!);
const dateText = (value: Date) => new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Africa/Lagos', dateStyle: 'medium', timeStyle: 'short',
}).format(value) + ' WAT';

export function renderNotification(input: { to: string; name: string | null; content: Content;
  dashboardUrl: string; supportEmail?: string; supportPhone?: string; supportWhatsapp?: string }): TransactionalEmail {
  const text = escapeHtml;
  const content = input.content;
  let subject: string;
  let message: string;
  switch (content.kind) {
    case 'ACCOUNT_INVITATION':
      subject = 'Your Megatron invitation';
      message = `<p>Your customer profile is ready. Open your invitation and continue with Google using this email address.</p>
<p><a href="${text(content.url)}">Accept your invitation</a></p>
<p>This invitation expires on ${text(dateText(content.expiresAt))}. It requires verified Google sign-in.</p>`;
      break;
    case 'VOUCHER_ISSUED': case 'VOUCHER_RESENT':
      subject = content.kind === 'VOUCHER_ISSUED' ? 'Your Megatron voucher' : 'Your Megatron voucher, resent';
      message = `<p>Your voucher for ${text(content.plan)} is <strong>${text(content.code)}</strong>.</p>
<p>Keep this code private and show it to staff when you check in. Access starts after staff activate it.</p>
${content.awaitingReview ? '<p>Your payment still requires verification by staff.</p>' : '<p>Your payment has been verified.</p>'}`;
      break;
    case 'PURCHASE_REJECTED': case 'VOUCHER_REVOKED':
      subject = content.kind === 'PURCHASE_REJECTED' ? 'Your Megatron purchase was rejected' : 'Your Megatron voucher was revoked';
      message = `<p>${content.kind === 'PURCHASE_REJECTED' ? 'Staff rejected your purchase' : 'Staff revoked your unused voucher'} for ${text(content.plan)}.</p>
<p>Reason: ${text(content.reason)}</p><p>This voucher can no longer activate access.</p>`;
      break;
    case 'SESSION_ACTIVATED':
      subject = 'Your Megatron plan was activated';
      message = `<p>Staff activated ${text(content.plan)} on ${text(dateText(content.startedAt))}.</p>
<p>Access for your first check-in ends on ${text(dateText(content.accessEndsAt))}.</p>
${content.expiresAt ? `<p>Your plan's saved deadline is ${text(dateText(content.expiresAt))}.</p>`
        : '<p>Attendance days count when staff check you in on a new date. Days you do not attend remain available.</p>'}`;
      break;
  }
  const support = [input.supportEmail, input.supportPhone, input.supportWhatsapp].filter(Boolean).map((value) => text(value!));
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${text(subject)}</title></head>
<body style="margin:0;background:#f4f4f4;color:#202020;font-family:Arial,sans-serif;line-height:1.6">
<main style="max-width:560px;margin:24px auto;padding:28px;background:#fff">
<p style="font-weight:bold">Megatron</p><h1 style="font-size:24px">${text(subject)}</h1>
<p>Hello ${text(input.name || 'there')},</p>${message}
<p><a href="${text(input.dashboardUrl)}">View your account</a></p>
${support.length ? `<p>Contact support: ${support.join(' · ')}</p>` : ''}
</main></body></html>`;
  return { to: input.to, subject, html };
}
