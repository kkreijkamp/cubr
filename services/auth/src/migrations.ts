import type { Migration } from '@cubr/common';

/** auth schema (docs/SPEC.md section 7.1). Applied by migrate() at startup; statements are idempotent. */
export const migrations: Migration[] = [
  {
    id: '001_init',
    sql: `
      CREATE TABLE IF NOT EXISTS auth.users (
        id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        username      text NOT NULL,
        email         text NOT NULL,
        password_hash text NOT NULL,
        display_name  text,
        bio           text,
        country       char(2),
        wca_id        text,
        created_at    timestamptz NOT NULL DEFAULT now(),
        last_login_at timestamptz
      );
      CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower ON auth.users (lower(username));
      CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower ON auth.users (lower(email));
      CREATE TABLE IF NOT EXISTS auth.user_settings (
        user_id    uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
        settings   jsonb NOT NULL DEFAULT '{}',
        updated_at timestamptz NOT NULL DEFAULT now()
      );
    `,
  },
  {
    id: '002_avatars',
    sql: `
      -- profile pictures: small pre-resized images (~20-40 KB) stored next to the account;
      -- users.avatar_version (a content hash) makes every picture URL unique -> cacheable forever
      ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS avatar_version text;
      CREATE TABLE IF NOT EXISTS auth.avatars (
        user_id      uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
        content_type text NOT NULL CHECK (content_type IN ('image/webp', 'image/jpeg', 'image/png')),
        bytes        bytea NOT NULL,
        version      text NOT NULL,
        updated_at   timestamptz NOT NULL DEFAULT now()
      );
    `,
  },
  {
    id: '003_password_resets',
    sql: `
      -- password-reset links: only the SHA-256 of the token is stored (a leaked table resets
      -- nothing); a row is deleted when used, and every row of the user goes with it
      CREATE TABLE IF NOT EXISTS auth.password_resets (
        token_hash bytea PRIMARY KEY,
        user_id    uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
        expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS password_resets_user ON auth.password_resets (user_id);
    `,
  },
  {
    id: '004_private_profiles',
    sql: `
      -- a private profile shows strangers only the username and picture; mirrored into the Redis set
      -- auth:private-users, which the services with public per-user endpoints read
      ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS profile_private boolean NOT NULL DEFAULT false;
    `,
  },
  {
    id: '005_supporters',
    sql: `
      -- Ko-fi supporters for the about page: one row per Ko-fi message (retries collapse), keeping
      -- only the public name, the kind of support and when; hidden lets the maintainer drop a name
      CREATE TABLE IF NOT EXISTS auth.supporters (
        message_id      text PRIMARY KEY,
        kind            text NOT NULL,
        name            text,
        is_public       boolean NOT NULL,
        is_subscription boolean NOT NULL DEFAULT false,
        tier            text,
        received_at     timestamptz NOT NULL,
        hidden          boolean NOT NULL DEFAULT false
      );
    `,
  },
  {
    id: '006_identities',
    sql: `
      -- Sign-in with Google, Apple or GitHub (routes/oauth.ts). An account made that way has no
      -- password until it sets one with a reset link.
      ALTER TABLE auth.users ALTER COLUMN password_hash DROP NOT NULL;
      -- one row per linked provider account; subject = the provider's stable user id
      CREATE TABLE IF NOT EXISTS auth.user_identities (
        provider     text NOT NULL CHECK (provider IN ('google', 'apple', 'github')),
        subject      text NOT NULL,
        user_id      uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
        email        text,
        created_at   timestamptz NOT NULL DEFAULT now(),
        last_used_at timestamptz,
        PRIMARY KEY (provider, subject)
      );
      -- at most one account per provider per cubr user
      CREATE UNIQUE INDEX IF NOT EXISTS user_identities_user_provider ON auth.user_identities (user_id, provider);
    `,
  },
  {
    id: '007_email_changes',
    sql: `
      -- a change of email waiting for its confirmation link (emailChange.ts): only the SHA-256 of
      -- the token is stored; asking again replaces the user's pending change, confirming deletes it
      CREATE TABLE IF NOT EXISTS auth.email_changes (
        token_hash bytea PRIMARY KEY,
        user_id    uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
        new_email  text NOT NULL,
        expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS email_changes_user ON auth.email_changes (user_id);
    `,
  },
  {
    id: '008_email_confirmation',
    sql: `
      -- Confirming the account's own email (routes/auth.ts): at sign-up the address gets a link (a row
      -- in auth.email_changes whose new_email is the current address). Password-reset links only go to
      -- a confirmed address, so an account made with a typo or with someone else's address can't be
      -- taken over by whoever reads that inbox.
      ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS email_verified_at timestamptz;
      -- the accounts made before this keep getting reset links until they confirm: nobody is locked out
      ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS predates_email_confirmation boolean NOT NULL DEFAULT false;
      UPDATE auth.users SET predates_email_confirmation = true;
      -- an address Google, Apple or GitHub vouched for (a connected account with the same email) is
      -- confirmed already, from when it was connected
      UPDATE auth.users u SET email_verified_at = i.first_seen
        FROM (SELECT user_id, lower(email) AS email, min(created_at) AS first_seen
                FROM auth.user_identities WHERE email IS NOT NULL GROUP BY user_id, lower(email)) i
       WHERE i.user_id = u.id AND i.email = lower(u.email) AND u.email_verified_at IS NULL;
    `,
  },
  {
    id: '009_suspension',
    sql: `
      -- a moderator's suspension (routes/moderation.ts): no sign-in while it's set, a note on why
      ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS suspended_at timestamptz;
      ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS suspended_note text;
    `,
  },
  {
    id: '010_moderation_log',
    sql: `
      -- what moderation did (routes/moderation.ts, deploy/vps/moderate.sh), kept 2 years: the records Tier 2
      -- of the online-safety codes asks for (decided 2026-11-26). user_id isn't a foreign key: a record
      -- outlives a deleted account; username is the name it had then. A room's chat has no account.
      CREATE TABLE IF NOT EXISTS auth.moderation_log (
        id       bigserial PRIMARY KEY,
        at       timestamptz NOT NULL DEFAULT now(),
        action   text NOT NULL,
        user_id  uuid,
        username text,
        detail   text
      );
      CREATE INDEX IF NOT EXISTS moderation_log_at ON auth.moderation_log (at);
    `,
  },
  {
    id: '011_backoffice',
    sql: `
      -- The backoffice (routes/admin.ts). The log also says who acted: 'moderate.sh' (the VM) or
      -- 'admin:<username>', and from which address a backoffice request came; its sign-ins and failed
      -- attempts are logged too. Records from before say nothing: they were all moderate.sh's.
      ALTER TABLE auth.moderation_log ADD COLUMN IF NOT EXISTS actor text;
      ALTER TABLE auth.moderation_log ADD COLUMN IF NOT EXISTS ip text;
      UPDATE auth.moderation_log SET actor = 'moderate.sh' WHERE actor IS NULL;
      CREATE INDEX IF NOT EXISTS moderation_log_user ON auth.moderation_log (user_id, at);
      -- an admin's authenticator app (admin/totp.ts): its secret in base32, and the step of the last
      -- code used, so a code works only once. Removed from the VM only (moderate.sh reset-admin-2fa).
      CREATE TABLE IF NOT EXISTS auth.admin_two_factor (
        user_id    uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
        secret     text NOT NULL,
        last_step  bigint NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      -- the backoffice's account list, newest first, and its search
      CREATE INDEX IF NOT EXISTS users_created_at ON auth.users (created_at);
    `,
  },
];
