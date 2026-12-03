// Email one-time codes (OTP) for login, stored in our own Postgres table (public.login_otp).
// No third-party OTP service: we generate the code, keep only a hash of it, and email it.
//
//   issue()   - after the password is correct: create a challenge (or reuse the live one)
//   verify()  - check the code the user typed; a challenge can be used once
//   resend()  - send a fresh code, but only 2 minutes after the previous one
const crypto = require('crypto');
const { getClient, query } = require('../db/pool');

const OTP_TTL_SECONDS = 120;            // a code is valid for 2 minutes
const RESEND_COOLDOWN_SECONDS = 120;    // "Resend" unlocks 2 minutes after the last code was sent
const MAX_ATTEMPTS = 5;                 // wrong guesses allowed per code before the login must restart
const MAX_RESENDS = 5;                  // new codes allowed per login
const CHALLENGE_MAX_AGE_SECONDS = 15 * 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const secret = () => process.env.JWT_SECRET || 'dev-only-change-me';
const generateCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');
const hashCode = (challengeId, code) =>
  crypto.createHmac('sha256', secret()).update(`${challengeId}:${code}`).digest('hex');
const sameHash = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const fail = (status, error, extra = {}) => ({ ok: false, status, error, ...extra });
const clock = seconds => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

// Seconds left on the code and until "Resend" unlocks, measured by the database clock.
const TIMING = `
  ceil(greatest(0, extract(epoch from (expires_at - now()))))::int as expires_in,
  ceil(greatest(0, extract(epoch from (last_sent_at + make_interval(secs => ${RESEND_COOLDOWN_SECONDS}) - now()))))::int as resend_in`;

function maskEmail(email) {
  const [name, domain] = String(email).split('@');
  return domain ? `${name.slice(0, 2)}•••@${domain}` : '•••';
}

async function transaction(work) {
  const conn = await getClient();
  try {
    await conn.query('BEGIN');
    const result = await work(conn);
    await conn.query('COMMIT');
    return result;
  } catch (error) {
    await conn.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    conn.release();
  }
}

// Start a login challenge for a user whose password was already checked.
// Returns { challengeId, email, code, expiresIn, resendIn }. `code` is null when a code sent in the
// last 2 minutes is still live: we reuse it instead of emailing again (stops email spamming).
function issue({ userId, email, sessionUser }) {
  return transaction(async conn => {
    await conn.query('select pg_advisory_xact_lock(hashtext($1))', ['login_otp:' + userId]);
    const live = (await conn.query(
      `select challenge_id, email, ${TIMING} from login_otp
        where user_id = $1 and consumed_at is null and attempts < ${MAX_ATTEMPTS}
          and last_sent_at > now() - make_interval(secs => ${RESEND_COOLDOWN_SECONDS})
        order by created_at desc limit 1`, [userId])).rows[0];
    if (live) {
      return { challengeId: live.challenge_id, email: live.email, code: null,
               expiresIn: live.expires_in, resendIn: live.resend_in };
    }
    await conn.query('update login_otp set consumed_at = now() where user_id = $1 and consumed_at is null', [userId]);
    await conn.query(`delete from login_otp where created_at < now() - interval '1 day'`);
    const challengeId = crypto.randomUUID();
    const code = generateCode();
    await conn.query(
      `insert into login_otp (challenge_id, user_id, email, login_user, code_hash, expires_at)
       values ($1, $2, $3, $4, $5, now() + make_interval(secs => ${OTP_TTL_SECONDS}))`,
      [challengeId, userId, email, JSON.stringify(sessionUser), hashCode(challengeId, code)]);
    return { challengeId, email, code, expiresIn: OTP_TTL_SECONDS, resendIn: RESEND_COOLDOWN_SECONDS };
  });
}

// Check a typed code. On success the challenge is used up and the stored session user is returned.
function verify(challengeId, code) {
  if (!UUID.test(String(challengeId)) || !/^\d{6}$/.test(String(code)))
    return Promise.resolve(fail(400, 'Enter the 6-digit code from your email.'));
  return transaction(async conn => {
    const row = (await conn.query(
      'select *, expires_at <= now() as expired from login_otp where challenge_id = $1 for update',
      [challengeId])).rows[0];
    if (!row || row.consumed_at) return fail(410, 'This code is no longer valid. Please log in again.');
    if (row.expired) return fail(400, 'This code has expired. Request a new one.', { expired: true });
    if (!sameHash(row.code_hash, hashCode(challengeId, code))) {
      const attempts = row.attempts + 1;
      const burned = attempts >= MAX_ATTEMPTS;
      await conn.query(
        'update login_otp set attempts = $2, consumed_at = case when $3::boolean then now() else null end where challenge_id = $1',
        [challengeId, attempts, burned]);
      return burned
        ? fail(429, 'Too many incorrect codes. Please log in again.')
        : fail(401, `Incorrect code. ${MAX_ATTEMPTS - attempts} attempt${MAX_ATTEMPTS - attempts === 1 ? '' : 's'} left.`);
    }
    await conn.query('update login_otp set consumed_at = now() where challenge_id = $1', [challengeId]);
    return { ok: true, userId: row.user_id, sessionUser: row.login_user };
  });
}

// Make a new code for an existing challenge. Refused until 2 minutes after the previous one was sent.
function resend(challengeId) {
  if (!UUID.test(String(challengeId))) return Promise.resolve(fail(410, 'This login session has ended. Please log in again.'));
  return transaction(async conn => {
    const row = (await conn.query(
      `select *, ${TIMING},
              created_at < now() - make_interval(secs => ${CHALLENGE_MAX_AGE_SECONDS}) as too_old
         from login_otp where challenge_id = $1 for update`, [challengeId])).rows[0];
    if (!row || row.consumed_at || row.too_old || row.resend_count >= MAX_RESENDS)
      return fail(410, 'This login session has ended. Please log in again.');
    if (row.resend_in > 0)
      return fail(429, `Please wait ${clock(row.resend_in)} before requesting a new code.`, { retryAfter: row.resend_in });
    const code = generateCode();
    await conn.query(
      `update login_otp
          set code_hash = $2, expires_at = now() + make_interval(secs => ${OTP_TTL_SECONDS}),
              last_sent_at = now(), attempts = 0, resend_count = resend_count + 1
        where challenge_id = $1`, [challengeId, hashCode(challengeId, code)]);
    return { ok: true, email: row.email, code, expiresIn: OTP_TTL_SECONDS, resendIn: RESEND_COOLDOWN_SECONDS };
  });
}

// The email could not be sent: throw away a brand-new challenge...
const discard = challengeId =>
  query('update login_otp set consumed_at = now() where challenge_id = $1', [challengeId]);

// ...or, for a failed resend, invalidate the unsent code and let the user try again straight away.
const abandonSend = challengeId =>
  query(`update login_otp set expires_at = now(),
                last_sent_at = now() - make_interval(secs => ${RESEND_COOLDOWN_SECONDS})
          where challenge_id = $1`, [challengeId]);

module.exports = { issue, verify, resend, discard, abandonSend, maskEmail,
                   OTP_TTL_SECONDS, RESEND_COOLDOWN_SECONDS };
