import 'server-only';
import nodemailer from 'nodemailer';
import { absoluteUrl } from '@/lib/seo';

export const CONTACT_EMAIL = 'casaio.official@gmail.com';

export function isValidEmail(value: string) {
  return value.length <= 254 && !/[\r\n]/.test(value) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character] || character);
}

function createTransporter() {
  const user = process.env.CONTACT_EMAIL_USER;
  const password = process.env.CONTACT_EMAIL_APP_PASSWORD;
  if (!user || !password) throw new Error('Contact email is not configured.');

  return {
    user,
    transporter: nodemailer.createTransport({
      service: 'gmail',
      auth: { user, pass: password },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 20000,
    }),
  };
}

export function isContactEmailConfigured() {
  return Boolean(process.env.CONTACT_EMAIL_USER && process.env.CONTACT_EMAIL_APP_PASSWORD);
}

export async function sendCustomerLifecycleEmail(input: {
  to: string; subject: string; message: string; path: string;
}): Promise<boolean> {
  const { user, transporter } = createTransporter();
  const safePath = input.path.startsWith('/') && !input.path.startsWith('//') ? input.path : '/account/orders';
  const link = absoluteUrl(safePath);
  const subject = input.subject.replace(/[\r\n]/g, ' ').slice(0, 160);
  const message = input.message.slice(0, 1000);
  const info = await transporter.sendMail({
    from: `Casaio <${user}>`,
    to: input.to,
    replyTo: CONTACT_EMAIL,
    subject,
    text: `Hello,\n\n${message}\n\nView your Casaio account: ${link}\n\nCasaio Support`,
    html: `<p>Hello,</p><p>${escapeHtml(message).replaceAll('\n', '<br>')}</p><p><a href="${escapeHtml(link)}">View your Casaio account</a></p><p>Casaio Support</p>`,
  });
  return Array.isArray(info.accepted) && info.accepted.some((address) => String(address).toLowerCase() === input.to.toLowerCase());
}

export async function sendContactNotification({ name, email, message }: { name: string; email: string; message: string }) {
  const { user, transporter } = createTransporter();
  await transporter.sendMail({
    from: `Casaio Support <${user}>`,
    to: CONTACT_EMAIL,
    replyTo: email,
    subject: `Casaio customer inquiry${name ? ` from ${name}` : ''}`,
    text: `Hello Casaio Support,\n\nA customer sent a message through the Casaio website.\n\nName: ${name || 'Not provided'}\nCustomer email: ${email}\n\nMessage:\n${message}\n`,
    html: `<p>Hello Casaio Support,</p><p>A customer sent a message through the Casaio website.</p><p><strong>Name:</strong> ${escapeHtml(name || 'Not provided')}<br><strong>Customer email:</strong> ${escapeHtml(email)}</p><p><strong>Message:</strong></p><p>${escapeHtml(message).replaceAll('\n', '<br>')}</p>`,
  });
}

export async function sendContactReply({ name, email, originalMessage, reply }: { name: string; email: string; originalMessage: string; reply: string }) {
  const { user, transporter } = createTransporter();
  const subject = 'Re: Casaio customer inquiry';
  await transporter.sendMail({
    from: `Casaio Support <${user}>`,
    to: email,
    replyTo: user,
    subject,
    text: `Hi ${name || 'there'},\n\n${reply}\n\n--- Original message ---\n${originalMessage}\n`,
    html: `<p>Hi ${escapeHtml(name || 'there')},</p><p>${escapeHtml(reply).replaceAll('\n', '<br>')}</p><hr><p><strong>Original message</strong></p><blockquote>${escapeHtml(originalMessage).replaceAll('\n', '<br>')}</blockquote>`,
  });
}
