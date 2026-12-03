-- Patch 7: email one-time codes (OTP) for every login.
-- Run once in the Supabase SQL Editor (safe to run again).
-- Only a hash of each code is stored, never the code itself.

create table if not exists public.login_otp (
    challenge_id  uuid primary key,
    user_id       text not null,                       -- Supabase user id (or demo-user id)
    email         text not null,                       -- where the code was sent
    login_user    jsonb not null,                      -- who to log in once the code is verified
    code_hash     text not null,                       -- HMAC of the 6-digit code
    expires_at    timestamptz not null,                -- code is valid for 2 minutes
    last_sent_at  timestamptz not null default now(),  -- "Resend" unlocks 2 minutes after this
    resend_count  integer not null default 0,
    attempts      integer not null default 0,          -- wrong guesses on the current code
    consumed_at   timestamptz,                         -- set when used, or when the challenge is burned
    created_at    timestamptz not null default now()
);

create index if not exists login_otp_user_idx    on public.login_otp (user_id, created_at desc);
create index if not exists login_otp_created_idx on public.login_otp (created_at);

-- The backend connects with the database owner role (bypasses RLS). Enabling RLS with no
-- policies blocks direct access to this table through the public Supabase API.
alter table public.login_otp enable row level security;
