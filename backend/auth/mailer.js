const nodemailer = require('nodemailer');
const tls = require('tls');

let transport;

function getSystemTlsOptions() {
  if (typeof tls.getCACertificates !== 'function') return undefined;
  try {
    const ca = [...tls.getCACertificates('default'), ...tls.getCACertificates('system')];
    return ca.length ? { ca } : undefined;
  } catch (error) {
    return undefined;
  }
}

function getTransport() {
  if (transport) return transport;
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS } = process.env;
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS)
    throw new Error('SMTP_HOST, SMTP_USER and SMTP_PASS must be configured to send login OTPs');
  const tlsOptions = getSystemTlsOptions();
  transport = nodemailer.createTransport({
    host: SMTP_HOST,
    port: Number(SMTP_PORT || 587),
    secure: String(SMTP_PORT || 587) === '465',
    auth: { user: SMTP_USER, pass: SMTP_PASS },
    ...(tlsOptions ? { tls: tlsOptions } : {}),
  });
  return transport;
}

// Values copied from .env.example ("your-email@gmail.com", "your-gmail-app-password") count as not configured.
const isReal = value => Boolean(value && value.trim() && !/^your[-_ ]/i.test(value.trim()));
const smtpConfigured = () => isReal(process.env.SMTP_HOST) && isReal(process.env.SMTP_USER) && isReal(process.env.SMTP_PASS);

// Emails a 6-digit login code that is valid for 2 minutes.
// If SMTP is not configured and NODE_ENV is not "production", the code is printed in the backend
// terminal instead, so you can develop and test without an email account.
async function sendLoginOtp(email, code) {
  if (!smtpConfigured() && process.env.NODE_ENV !== 'production') {
    console.log(`\n[DEV] StitchStock login code for ${email}: ${code}   (valid 2 minutes; SMTP not configured, so it was not emailed)\n`);
    return;
  }
  const from = process.env.SMTP_FROM || process.env.SMTP_USER;
  try {
    await getTransport().sendMail({
      from,
      to: email,
      subject: 'Your StitchStock login code',
      text: `Your StitchStock login code is ${code}.\n\nIt is valid for 2 minutes. If you did not try to log in, you can ignore this email and nobody will be signed in.`,
      html: `<div style="font-family:Arial,sans-serif;max-width:420px;margin:auto;padding:24px;border:1px solid #f0d5dc;border-radius:14px">
      <h2 style="margin:0 0 12px;color:#7a3d52">StitchStock</h2>
      <p>Use this code to finish logging in:</p>
      <p style="font-size:32px;letter-spacing:8px;font-weight:bold;margin:16px 0;color:#d94f7a">${code}</p>
      <p style="color:#666">It is valid for <strong>2 minutes</strong>. If you did not try to log in, you can ignore this email.</p>
    </div>`,
    });
  } catch (error) {
    transport = null;
    throw error;
  }
}

async function sendPasswordResetLink(email, resetLink) {
  const from = process.env.SMTP_FROM || process.env.SMTP_USER;
  await getTransport().sendMail({
    from,
    to: email,
    subject: 'Reset your StitchStock password',
    text: `Use this link to reset your StitchStock password. It expires in 15 minutes and can only be used once:\n\n${resetLink}\n\nIf you did not request a reset, you can ignore this email.`,
    html: `<p>Use the link below to reset your StitchStock password. It expires in 15 minutes and can only be used once.</p><p><a href="${resetLink}">Reset your password</a></p><p>If you did not request a reset, you can ignore this email.</p>`,
  });
}

module.exports = { sendLoginOtp, sendPasswordResetLink };
