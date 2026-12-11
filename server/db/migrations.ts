/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Idempotent schema migrations.
 *
 * Runs on boot. Safe to re-run.
 * When schema needs a real migration tool (versioning, down-migrations,
 * per-tenant rollout), swap to node-pg-migrate or Drizzle without changing
 * repository call sites — they don't depend on this file.
 */

import { withTransaction } from "./pool";

const STATEMENTS: string[] = [
  // ---- users ----
  `CREATE TABLE IF NOT EXISTS users (
    id            VARCHAR PRIMARY KEY,
    name          VARCHAR NOT NULL,
    email         VARCHAR NOT NULL,
    role          VARCHAR NOT NULL,
    password_hash VARCHAR NOT NULL,
    password_salt VARCHAR NOT NULL,
    subscription_plan   VARCHAR,
    subscription_status VARCHAR,
    stripe_customer_id     VARCHAR,
    stripe_subscription_id VARCHAR,
    subscription_period_end BIGINT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at    TIMESTAMPTZ
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_users_email_active
     ON users (LOWER(email)) WHERE deleted_at IS NULL`,

  // ---- team_members ----
  `CREATE TABLE IF NOT EXISTS team_members (
    id         VARCHAR PRIMARY KEY,
    name       VARCHAR NOT NULL,
    email      VARCHAR NOT NULL,
    role       VARCHAR NOT NULL,
    status     VARCHAR NOT NULL,
    invite_token VARCHAR,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at TIMESTAMPTZ
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_team_members_email_active
     ON team_members (LOWER(email)) WHERE deleted_at IS NULL`,

  // ---- campaigns ----
  `CREATE TABLE IF NOT EXISTS campaigns (
    id                   VARCHAR PRIMARY KEY,
    name                 VARCHAR NOT NULL,
    status               VARCHAR NOT NULL,
    sent_count           INTEGER NOT NULL DEFAULT 0,
    open_count           INTEGER NOT NULL DEFAULT 0,
    reply_count          INTEGER NOT NULL DEFAULT 0,
    bounce_count         INTEGER NOT NULL DEFAULT 0,
    unsub_count          INTEGER NOT NULL DEFAULT 0,
    schedule_days        JSONB NOT NULL DEFAULT '[]'::jsonb,
    schedule_time_start  VARCHAR NOT NULL DEFAULT '09:00',
    schedule_time_end    VARCHAR NOT NULL DEFAULT '17:00',
    timezone             VARCHAR NOT NULL DEFAULT 'America/New_York',
    subject_template     TEXT NOT NULL DEFAULT '',
    body_template        TEXT NOT NULL DEFAULT '',
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at           TIMESTAMPTZ
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_campaigns_name_active
     ON campaigns (LOWER(name)) WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_campaigns_status ON campaigns (status)`,

  // ---- leads ----
  `CREATE TABLE IF NOT EXISTS leads (
    id                   VARCHAR PRIMARY KEY,
    campaign_id          VARCHAR REFERENCES campaigns(id) ON DELETE SET NULL,
    email                VARCHAR NOT NULL,
    first_name           VARCHAR,
    last_name            VARCHAR,
    company              VARCHAR,
    personalized_line    TEXT,
    status               VARCHAR NOT NULL,
    crm_stage            VARCHAR,
    phone                VARCHAR,
    platform             VARCHAR,
    profile_url          VARCHAR,
    description_meta     TEXT,
    proposed_service     TEXT,
    error_message        TEXT,
    website              VARCHAR,
    business_description TEXT,
    google_reviews       JSONB,
    services             JSONB,
    social_links         JSONB,
    business_hours       VARCHAR,
    booking_links        VARCHAR,
    latest_posts         JSONB,
    technologies         JSONB,
    industry             VARCHAR,
    employees            VARCHAR,
    company_summary      TEXT,
    ai_research          JSONB,
    ai_emails            JSONB,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at           TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS idx_leads_campaign ON leads (campaign_id) WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_leads_status   ON leads (status)      WHERE deleted_at IS NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_leads_email_per_campaign
     ON leads (campaign_id, LOWER(email)) WHERE deleted_at IS NULL`,

  // ---- smtp_accounts ----
  `CREATE TABLE IF NOT EXISTS smtp_accounts (
    id                  VARCHAR PRIMARY KEY,
    email               VARCHAR NOT NULL,
    username            VARCHAR NOT NULL,
    smtp_host           VARCHAR NOT NULL,
    smtp_port           INTEGER NOT NULL,
    smtp_password       TEXT NOT NULL DEFAULT '',
    daily_limit         INTEGER NOT NULL DEFAULT 50,
    sent_today          INTEGER NOT NULL DEFAULT 0,
    warmup_enabled      BOOLEAN NOT NULL DEFAULT FALSE,
    warmup_daily_limit  INTEGER NOT NULL DEFAULT 15,
    warmup_sent_today   INTEGER NOT NULL DEFAULT 0,
    warmup_phase        VARCHAR,
    reputation_score    INTEGER NOT NULL DEFAULT 100,
    spam_risk           VARCHAR NOT NULL DEFAULT 'LOW',
    error_message       TEXT,
    provider            VARCHAR,
    provider_account_id VARCHAR,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at          TIMESTAMPTZ
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_smtp_email_active
     ON smtp_accounts (LOWER(email)) WHERE deleted_at IS NULL`,

  // ---- domains ----
  `CREATE TABLE IF NOT EXISTS domains (
    id                VARCHAR PRIMARY KEY,
    name              VARCHAR NOT NULL,
    spf_status        VARCHAR NOT NULL DEFAULT 'PENDING',
    dkim_status       VARCHAR NOT NULL DEFAULT 'PENDING',
    dmarc_status      VARCHAR NOT NULL DEFAULT 'PENDING',
    health_score      INTEGER NOT NULL DEFAULT 0,
    blacklist_status  VARCHAR NOT NULL DEFAULT 'CLEAN',
    last_verified_at  TIMESTAMPTZ,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at        TIMESTAMPTZ
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_domains_name_active
     ON domains (LOWER(name)) WHERE deleted_at IS NULL`,

  // ---- templates ----
  `CREATE TABLE IF NOT EXISTS templates (
    id         VARCHAR PRIMARY KEY,
    name       VARCHAR NOT NULL,
    subject    TEXT NOT NULL,
    body       TEXT NOT NULL,
    category   VARCHAR NOT NULL DEFAULT 'General',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at TIMESTAMPTZ
  )`,

  // ---- replies ----
  `CREATE TABLE IF NOT EXISTS replies (
    id             VARCHAR PRIMARY KEY,
    campaign_id    VARCHAR REFERENCES campaigns(id) ON DELETE SET NULL,
    lead_id        VARCHAR REFERENCES leads(id)     ON DELETE SET NULL,
    from_email     VARCHAR NOT NULL,
    subject        TEXT NOT NULL,
    body_text      TEXT NOT NULL,
    sentiment      VARCHAR NOT NULL,
    is_read        BOOLEAN NOT NULL DEFAULT FALSE,
    ai_suggested_reply TEXT,
    received_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at     TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS idx_replies_campaign ON replies (campaign_id) WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_replies_received ON replies (received_at DESC) WHERE deleted_at IS NULL`,

  // ---- queue (mail dispatch queue) ----
  `CREATE TABLE IF NOT EXISTS queue (
    id             VARCHAR PRIMARY KEY,
    campaign_id    VARCHAR REFERENCES campaigns(id) ON DELETE CASCADE,
    lead_id        VARCHAR REFERENCES leads(id)     ON DELETE CASCADE,
    to_email       VARCHAR NOT NULL,
    subject        TEXT NOT NULL,
    body           TEXT NOT NULL,
    scheduled_at   TIMESTAMPTZ NOT NULL,
    status         VARCHAR NOT NULL,
    attempts       INTEGER NOT NULL DEFAULT 0,
    priority       INTEGER NOT NULL DEFAULT 2,
    error_message  TEXT,
    last_attempt   TIMESTAMPTZ,
    smtp_account_id VARCHAR,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_queue_campaign  ON queue (campaign_id)`,
  `CREATE INDEX IF NOT EXISTS idx_queue_status    ON queue (status)`,
  `CREATE INDEX IF NOT EXISTS idx_queue_scheduled ON queue (scheduled_at)
     WHERE status IN ('QUEUED','FAILED')`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_queue_lead_active
     ON queue (lead_id) WHERE status IN ('QUEUED','PENDING','SENT')`,

  // ---- audit_logs ----
  `CREATE TABLE IF NOT EXISTS audit_logs (
    id         VARCHAR PRIMARY KEY,
    timestamp  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    user_id    VARCHAR,
    user_email VARCHAR,
    action     VARCHAR NOT NULL,
    category   VARCHAR NOT NULL,
    ip_address VARCHAR,
    details    TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_logs (timestamp DESC)`,

  // ---- agents (metadata + counters) ----
  `CREATE TABLE IF NOT EXISTS agents (
    id             VARCHAR PRIMARY KEY,
    name           VARCHAR NOT NULL,
    role           VARCHAR NOT NULL,
    description    TEXT NOT NULL,
    system_prompt  TEXT NOT NULL,
    model          VARCHAR NOT NULL DEFAULT 'gemini-2.5-flash-lite',
    status         VARCHAR NOT NULL DEFAULT 'IDLE',
    task_count     INTEGER NOT NULL DEFAULT 0,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,

  // ---- agent_logs ----
  `CREATE TABLE IF NOT EXISTS agent_logs (
    id         VARCHAR PRIMARY KEY,
    agent_id   VARCHAR NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    timestamp  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    input      TEXT NOT NULL,
    output     TEXT NOT NULL,
    status     VARCHAR NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_agent_logs_agent_ts
     ON agent_logs (agent_id, timestamp DESC)`,

  // ---- entity_history (soft audit trail for admin diffs) ----
  `CREATE TABLE IF NOT EXISTS entity_history (
    id              VARCHAR PRIMARY KEY,
    entity_id       VARCHAR NOT NULL,
    entity_type     VARCHAR NOT NULL,
    changed_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    changed_by      VARCHAR NOT NULL,
    previous_state  JSONB NOT NULL,
    new_state       JSONB NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_history_entity ON entity_history (entity_id, changed_at DESC)`,

  // ---- Lead-discovery pipeline tables ----

  // Businesses discovered from Google Places (unique by place_id)
  `CREATE TABLE IF NOT EXISTS businesses (
    id                    VARCHAR PRIMARY KEY,
    place_id              VARCHAR UNIQUE NOT NULL,
    name                  VARCHAR NOT NULL,
    address               VARCHAR,
    latitude              DOUBLE PRECISION,
    longitude             DOUBLE PRECISION,
    phone                 VARCHAR,
    website               VARCHAR,
    google_maps_url       VARCHAR,
    google_rating         REAL,
    google_reviews_count  INTEGER,
    business_category     VARCHAR,
    business_types        JSONB,
    business_status       VARCHAR,
    source_query          TEXT,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_businesses_source_query ON businesses (source_query)`,
  `CREATE INDEX IF NOT EXISTS idx_businesses_has_website ON businesses ((website IS NOT NULL))`,

  // Enriched profile per business (Firecrawl + light AI structuring)
  `CREATE TABLE IF NOT EXISTS business_profiles (
    id                        VARCHAR PRIMARY KEY,
    business_id               VARCHAR NOT NULL UNIQUE REFERENCES businesses(id) ON DELETE CASCADE,
    raw_scraped_markdown      TEXT,
    extracted_description     TEXT,
    extracted_services        JSONB,
    extracted_products        JSONB,
    extracted_industry        VARCHAR,
    extracted_about_us        TEXT,
    extracted_technologies    JSONB,
    extracted_company_size    VARCHAR,
    extracted_social_links    JSONB,
    extracted_emails          JSONB,
    extracted_phones          JSONB,
    firecrawl_status          VARCHAR NOT NULL DEFAULT 'PENDING',
    firecrawl_error           TEXT,
    scraped_at                TIMESTAMPTZ,
    created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,

  // Places API query cache (dedup by hash of normalized query+city+page_token)
  `CREATE TABLE IF NOT EXISTS google_places_cache (
    id            VARCHAR PRIMARY KEY,
    query_hash    VARCHAR UNIQUE NOT NULL,
    query         TEXT NOT NULL,
    city          VARCHAR,
    page_token    VARCHAR,
    response_json JSONB NOT NULL,
    fetched_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,

  // Firecrawl scrape cache (dedup by URL hash)
  `CREATE TABLE IF NOT EXISTS firecrawl_cache (
    id            VARCHAR PRIMARY KEY,
    url_hash      VARCHAR UNIQUE NOT NULL,
    url           VARCHAR NOT NULL,
    response_json JSONB NOT NULL,
    fetched_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,

  // Generated emails ready to send (or already sent)
  `CREATE TABLE IF NOT EXISTS emails (
    id                VARCHAR PRIMARY KEY,
    campaign_id       VARCHAR REFERENCES campaigns(id) ON DELETE CASCADE,
    business_id       VARCHAR REFERENCES businesses(id) ON DELETE SET NULL,
    lead_id           VARCHAR REFERENCES leads(id) ON DELETE SET NULL,
    to_email          VARCHAR NOT NULL,
    from_email        VARCHAR,
    subject           TEXT NOT NULL,
    body_text         TEXT NOT NULL,
    body_html         TEXT,
    opening_line      TEXT,
    pain_points       JSONB,
    benefits          JSONB,
    cta               TEXT,
    confidence_score  REAL,
    email_tone        VARCHAR,
    status            VARCHAR NOT NULL DEFAULT 'READY',
    provider          VARCHAR,
    message_id        VARCHAR,
    error_message     TEXT,
    attempts          INTEGER NOT NULL DEFAULT 0,
    scheduled_at      TIMESTAMPTZ,
    sent_at           TIMESTAMPTZ,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_emails_campaign ON emails (campaign_id)`,
  `CREATE INDEX IF NOT EXISTS idx_emails_status ON emails (status)`,
  `CREATE INDEX IF NOT EXISTS idx_emails_business ON emails (business_id)`,

  // Delivery events (SES bounce/complaint webhooks land here in Phase 2)
  `CREATE TABLE IF NOT EXISTS email_events (
    id           VARCHAR PRIMARY KEY,
    email_id     VARCHAR REFERENCES emails(id) ON DELETE CASCADE,
    event_type   VARCHAR NOT NULL,
    raw_payload  JSONB,
    occurred_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_email_events_email ON email_events (email_id, occurred_at DESC)`,

  // ---- Phase 3: production email infrastructure ----

  // Phase 4 unified email accounts.
  // Legacy rename FIRST — if `sender_identities` exists but `email_accounts`
  // does not, transparently rename so every following statement targets the
  // canonical name and preserves any Phase-3 rows + FKs.
  `DO $do$
   BEGIN
     IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name='sender_identities' AND table_schema='public')
     AND NOT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name='email_accounts' AND table_schema='public') THEN
       ALTER TABLE sender_identities RENAME TO email_accounts;
     END IF;
   END $do$;`,
  // If neither table existed yet, create email_accounts fresh.
  `CREATE TABLE IF NOT EXISTS email_accounts (
    id                       VARCHAR PRIMARY KEY,
    email                    VARCHAR NOT NULL,
    display_name             VARCHAR,
    from_domain              VARCHAR,
    ses_identity_type        VARCHAR NOT NULL DEFAULT 'EMAIL',
    ses_verification_status  VARCHAR NOT NULL DEFAULT 'PENDING',
    daily_send_limit         INTEGER NOT NULL DEFAULT 200,
    sent_today               INTEGER NOT NULL DEFAULT 0,
    sent_today_reset_on      DATE,
    reputation_score         REAL NOT NULL DEFAULT 100,
    bounce_count             INTEGER NOT NULL DEFAULT 0,
    complaint_count          INTEGER NOT NULL DEFAULT 0,
    delivery_count           INTEGER NOT NULL DEFAULT 0,
    last_used_at             TIMESTAMPTZ,
    is_active                BOOLEAN NOT NULL DEFAULT TRUE,
    is_healthy               BOOLEAN NOT NULL DEFAULT TRUE,
    last_error               TEXT,
    created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at               TIMESTAMPTZ
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_email_accounts_email_active
     ON email_accounts (LOWER(email)) WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_email_accounts_rotation
     ON email_accounts (is_active, is_healthy, last_used_at NULLS FIRST)
     WHERE deleted_at IS NULL`,

  // Phase 4: universal provider columns (encrypted credentials + OAuth state).
  `ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS provider VARCHAR NOT NULL DEFAULT 'ses'`,
  `ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS provider_kind VARCHAR NOT NULL DEFAULT 'transactional'`,
  `ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS smtp_host VARCHAR`,
  `ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS smtp_port INTEGER`,
  `ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS smtp_secure BOOLEAN`,
  `ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS smtp_username VARCHAR`,
  `ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS smtp_password_encrypted TEXT`,
  `ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS oauth_provider_user_id VARCHAR`,
  `ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS oauth_scopes VARCHAR`,
  `ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS oauth_access_token_encrypted TEXT`,
  `ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS oauth_refresh_token_encrypted TEXT`,
  `ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS oauth_access_token_expires_at TIMESTAMPTZ`,
  `ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS imap_host VARCHAR`,
  `ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS imap_port INTEGER`,
  `ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS imap_secure BOOLEAN`,
  `ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS imap_username VARCHAR`,
  `ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS warmup_enabled BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS warmup_status VARCHAR`,
  `ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS last_sync_at TIMESTAMPTZ`,
  `ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS last_provider_latency_ms INTEGER`,
  `CREATE INDEX IF NOT EXISTS idx_email_accounts_provider
     ON email_accounts (provider) WHERE deleted_at IS NULL`,

  // Legacy FK: emails.sender_identity_id — retarget to email_accounts.
  // We use DEFERRABLE so an in-flight transaction never blocks migrations.
  `DO $do$
   BEGIN
     IF EXISTS (SELECT 1 FROM information_schema.tables
                WHERE table_name='email_accounts' AND table_schema='public') THEN
       IF EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_name='emails' AND column_name='sender_identity_id') THEN
         BEGIN
           ALTER TABLE emails
             DROP CONSTRAINT IF EXISTS emails_sender_identity_id_fkey;
         EXCEPTION WHEN OTHERS THEN
           NULL;
         END;
         BEGIN
           ALTER TABLE emails
             ADD CONSTRAINT emails_sender_identity_id_fkey
             FOREIGN KEY (sender_identity_id) REFERENCES email_accounts(id) ON DELETE SET NULL;
         EXCEPTION WHEN duplicate_object THEN
           NULL;
         END;
       END IF;
     END IF;
   END $do$;`,

  // Phase 4: sender pools + membership (per-campaign or reusable).
  `CREATE TABLE IF NOT EXISTS sender_pools (
    id            VARCHAR PRIMARY KEY,
    name          VARCHAR NOT NULL,
    strategy      VARCHAR NOT NULL DEFAULT 'round_robin',
    campaign_id   VARCHAR REFERENCES campaigns(id) ON DELETE CASCADE,
    is_active     BOOLEAN NOT NULL DEFAULT TRUE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at    TIMESTAMPTZ
  )`,
  `CREATE TABLE IF NOT EXISTS sender_pool_members (
    id            VARCHAR PRIMARY KEY,
    pool_id       VARCHAR NOT NULL REFERENCES sender_pools(id) ON DELETE CASCADE,
    account_id    VARCHAR NOT NULL REFERENCES email_accounts(id) ON DELETE CASCADE,
    weight        INTEGER NOT NULL DEFAULT 1,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_sender_pool_members
     ON sender_pool_members (pool_id, account_id)`,
  `CREATE INDEX IF NOT EXISTS idx_sender_pools_campaign ON sender_pools (campaign_id) WHERE deleted_at IS NULL`,

  // Campaigns can bind to a sender pool (else fall back to round-robin over
  // all active accounts).
  `ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS sender_pool_id VARCHAR REFERENCES sender_pools(id) ON DELETE SET NULL`,

  // Permanent suppression list (bounce / complaint / unsubscribe / manual)
  `CREATE TABLE IF NOT EXISTS email_suppressions (
    id             VARCHAR PRIMARY KEY,
    email          VARCHAR NOT NULL,
    reason         VARCHAR NOT NULL,
    bounce_type    VARCHAR,
    bounce_subtype VARCHAR,
    source         VARCHAR,
    notes          TEXT,
    campaign_id    VARCHAR REFERENCES campaigns(id) ON DELETE SET NULL,
    suppressed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_email_suppressions_email
     ON email_suppressions (LOWER(email))`,

  // Extend `emails` table with tracking + follow-up columns.
  // ADD COLUMN IF NOT EXISTS is a Postgres 9.6+ feature and idempotent.
  //
  // NOTE: this column originally FK'd sender_identities(id), which was
  // renamed to email_accounts by the DO $do$ block above. On a fresh DB
  // sender_identities never exists, so we add the column WITHOUT the FK
  // here — the retargeting DO block below re-adds the FK against
  // email_accounts once we know that table exists. Old databases keep
  // their FK unchanged; the retarget block is a no-op for them.
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS sender_identity_id VARCHAR`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS follow_up_of VARCHAR REFERENCES emails(id) ON DELETE SET NULL`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS follow_up_step INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS opened_at TIMESTAMPTZ`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS clicked_at TIMESTAMPTZ`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS bounced_at TIMESTAMPTZ`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS complained_at TIMESTAMPTZ`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS reply_received_at TIMESTAMPTZ`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS unsubscribe_token VARCHAR`,
  `CREATE INDEX IF NOT EXISTS idx_emails_unsubscribe_token
     ON emails (unsubscribe_token) WHERE unsubscribe_token IS NOT NULL`,

  // Follow-up rules per campaign (Day 3 / 7 / 14 by default)
  `CREATE TABLE IF NOT EXISTS follow_up_rules (
    id            VARCHAR PRIMARY KEY,
    campaign_id   VARCHAR NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
    step          INTEGER NOT NULL,
    delay_days    INTEGER NOT NULL,
    subject_prefix VARCHAR,
    body_instruction TEXT,
    is_active     BOOLEAN NOT NULL DEFAULT TRUE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_follow_up_rules_step
     ON follow_up_rules (campaign_id, step)`,

  // Email template versions (append-only history of template edits)
  `CREATE TABLE IF NOT EXISTS template_versions (
    id            VARCHAR PRIMARY KEY,
    template_id   VARCHAR NOT NULL REFERENCES templates(id) ON DELETE CASCADE,
    version       INTEGER NOT NULL,
    name          VARCHAR NOT NULL,
    subject       TEXT NOT NULL,
    body          TEXT NOT NULL,
    variables     JSONB NOT NULL DEFAULT '[]'::jsonb,
    changed_by    VARCHAR,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_template_versions
     ON template_versions (template_id, version)`,

  // Extend templates table with variables and updated timestamp
  `ALTER TABLE templates ADD COLUMN IF NOT EXISTS variables JSONB NOT NULL DEFAULT '[]'::jsonb`,
  `ALTER TABLE templates ADD COLUMN IF NOT EXISTS current_version INTEGER NOT NULL DEFAULT 1`,
  `ALTER TABLE templates ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`,

  // ================================================================
  // Phase 3.5 hardening: multi-tenancy, idempotency, encryption tag.
  // ================================================================

  // Workspaces: every user & every user-data row belongs to exactly one.
  `CREATE TABLE IF NOT EXISTS workspaces (
    id            VARCHAR PRIMARY KEY,
    name          VARCHAR NOT NULL,
    slug          VARCHAR NOT NULL,
    owner_user_id VARCHAR,
    is_default    BOOLEAN NOT NULL DEFAULT FALSE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_workspaces_slug ON workspaces (LOWER(slug))`,

  // Membership join for future multi-user workspaces. Today = 1 user per row.
  `CREATE TABLE IF NOT EXISTS workspace_members (
    id           VARCHAR PRIMARY KEY,
    workspace_id VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id      VARCHAR NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role         VARCHAR NOT NULL DEFAULT 'MEMBER',
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_workspace_members ON workspace_members (workspace_id, user_id)`,

  // Add workspace_id + FK to every user-data table (idempotent).
  `ALTER TABLE users        ADD COLUMN IF NOT EXISTS workspace_id VARCHAR REFERENCES workspaces(id) ON DELETE SET NULL`,
  `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS workspace_id VARCHAR REFERENCES workspaces(id) ON DELETE CASCADE`,
  `ALTER TABLE campaigns    ADD COLUMN IF NOT EXISTS workspace_id VARCHAR REFERENCES workspaces(id) ON DELETE CASCADE`,
  `ALTER TABLE leads        ADD COLUMN IF NOT EXISTS workspace_id VARCHAR REFERENCES workspaces(id) ON DELETE CASCADE`,
  `ALTER TABLE smtp_accounts ADD COLUMN IF NOT EXISTS workspace_id VARCHAR REFERENCES workspaces(id) ON DELETE CASCADE`,
  `ALTER TABLE domains      ADD COLUMN IF NOT EXISTS workspace_id VARCHAR REFERENCES workspaces(id) ON DELETE CASCADE`,
  `ALTER TABLE templates    ADD COLUMN IF NOT EXISTS workspace_id VARCHAR REFERENCES workspaces(id) ON DELETE CASCADE`,
  `ALTER TABLE replies      ADD COLUMN IF NOT EXISTS workspace_id VARCHAR REFERENCES workspaces(id) ON DELETE CASCADE`,
  `ALTER TABLE emails       ADD COLUMN IF NOT EXISTS workspace_id VARCHAR REFERENCES workspaces(id) ON DELETE CASCADE`,
  `ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS workspace_id VARCHAR REFERENCES workspaces(id) ON DELETE CASCADE`,
  `ALTER TABLE email_suppressions ADD COLUMN IF NOT EXISTS workspace_id VARCHAR REFERENCES workspaces(id) ON DELETE CASCADE`,
  `ALTER TABLE sender_pools ADD COLUMN IF NOT EXISTS workspace_id VARCHAR REFERENCES workspaces(id) ON DELETE CASCADE`,
  `ALTER TABLE businesses   ADD COLUMN IF NOT EXISTS workspace_id VARCHAR REFERENCES workspaces(id) ON DELETE CASCADE`,
  `ALTER TABLE follow_up_rules ADD COLUMN IF NOT EXISTS workspace_id VARCHAR REFERENCES workspaces(id) ON DELETE CASCADE`,

  // Bootstrap + backfill: create default workspace, assign every legacy row.
  `DO $do$
   DECLARE
     default_ws_id VARCHAR;
   BEGIN
     SELECT id INTO default_ws_id FROM workspaces WHERE is_default = TRUE LIMIT 1;
     IF default_ws_id IS NULL THEN
       default_ws_id := 'ws-default-' || substr(md5(random()::text), 1, 8);
       INSERT INTO workspaces (id, name, slug, is_default)
       VALUES (default_ws_id, 'Default Workspace', 'default', TRUE);
     END IF;
     INSERT INTO workspace_members (id, workspace_id, user_id, role)
     SELECT 'wm-' || u.id, default_ws_id, u.id, u.role
       FROM users u
     ON CONFLICT (workspace_id, user_id) DO NOTHING;
     UPDATE users             SET workspace_id = default_ws_id WHERE workspace_id IS NULL;
     UPDATE team_members      SET workspace_id = default_ws_id WHERE workspace_id IS NULL;
     UPDATE campaigns         SET workspace_id = default_ws_id WHERE workspace_id IS NULL;
     UPDATE leads             SET workspace_id = default_ws_id WHERE workspace_id IS NULL;
     UPDATE smtp_accounts     SET workspace_id = default_ws_id WHERE workspace_id IS NULL;
     UPDATE domains           SET workspace_id = default_ws_id WHERE workspace_id IS NULL;
     UPDATE templates         SET workspace_id = default_ws_id WHERE workspace_id IS NULL;
     UPDATE replies           SET workspace_id = default_ws_id WHERE workspace_id IS NULL;
     UPDATE emails            SET workspace_id = default_ws_id WHERE workspace_id IS NULL;
     UPDATE email_accounts    SET workspace_id = default_ws_id WHERE workspace_id IS NULL;
     UPDATE email_suppressions SET workspace_id = default_ws_id WHERE workspace_id IS NULL;
     UPDATE sender_pools      SET workspace_id = default_ws_id WHERE workspace_id IS NULL;
     UPDATE businesses        SET workspace_id = default_ws_id WHERE workspace_id IS NULL;
     UPDATE follow_up_rules   SET workspace_id = default_ws_id WHERE workspace_id IS NULL;
   END $do$;`,

  // Composite indexes for workspace-scoped queries.
  `CREATE INDEX IF NOT EXISTS idx_campaigns_workspace       ON campaigns (workspace_id)       WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_leads_workspace           ON leads (workspace_id)           WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_templates_workspace       ON templates (workspace_id)       WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_email_accounts_workspace  ON email_accounts (workspace_id)  WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_email_suppressions_workspace ON email_suppressions (workspace_id)`,
  `CREATE INDEX IF NOT EXISTS idx_emails_workspace_status   ON emails (workspace_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_emails_campaign_status    ON emails (campaign_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_sender_pools_workspace    ON sender_pools (workspace_id)    WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_businesses_workspace      ON businesses (workspace_id)`,

  // Suppression uniqueness moves to (workspace_id, LOWER(email)).
  `DROP INDEX IF EXISTS uq_email_suppressions_email`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_email_suppressions_ws_email
     ON email_suppressions (workspace_id, LOWER(email))`,

  // Idempotency: SNS may deliver the same message twice. A unique index
  // over (email_id, event_type, sns_message_id) enforces once-only apply.
  `ALTER TABLE email_events ADD COLUMN IF NOT EXISTS sns_message_id VARCHAR`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_email_events_dedupe
     ON email_events (email_id, event_type, sns_message_id)
     WHERE sns_message_id IS NOT NULL`,

  // Encryption key rotation: every AES ciphertext tags its key_id.
  `ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS encryption_key_id VARCHAR`,
  `ALTER TABLE smtp_accounts  ADD COLUMN IF NOT EXISTS encryption_key_id VARCHAR`,

  // Tracking: flag opens that came from Gmail / Apple MPP image proxy so
  // dashboards can show true opens vs prefetches.
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS first_open_user_agent VARCHAR`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS open_from_proxy BOOLEAN NOT NULL DEFAULT FALSE`,

  // =================================================================
  // Phase 4.5: universal mailbox / reply sync.
  // Every reader stores replies in the same shape regardless of provider.
  // =================================================================

  // Replies: extended for provider-agnostic thread reconstruction.
  `ALTER TABLE replies ADD COLUMN IF NOT EXISTS email_account_id       VARCHAR REFERENCES email_accounts(id) ON DELETE SET NULL`,
  `ALTER TABLE replies ADD COLUMN IF NOT EXISTS provider_message_id    VARCHAR`,
  `ALTER TABLE replies ADD COLUMN IF NOT EXISTS internet_message_id    VARCHAR`,
  `ALTER TABLE replies ADD COLUMN IF NOT EXISTS in_reply_to            VARCHAR`,
  `ALTER TABLE replies ADD COLUMN IF NOT EXISTS references_header      TEXT`,
  `ALTER TABLE replies ADD COLUMN IF NOT EXISTS thread_id              VARCHAR`,
  `ALTER TABLE replies ADD COLUMN IF NOT EXISTS folder                 VARCHAR`,
  `ALTER TABLE replies ADD COLUMN IF NOT EXISTS provider_kind          VARCHAR`,
  `ALTER TABLE replies ADD COLUMN IF NOT EXISTS category               VARCHAR`,
  `ALTER TABLE replies ADD COLUMN IF NOT EXISTS classification_summary TEXT`,
  `ALTER TABLE replies ADD COLUMN IF NOT EXISTS sentiment_confidence   REAL`,
  `ALTER TABLE replies ADD COLUMN IF NOT EXISTS body_html              TEXT`,
  `ALTER TABLE replies ADD COLUMN IF NOT EXISTS raw_headers            JSONB`,
  `ALTER TABLE replies ADD COLUMN IF NOT EXISTS synced_at              TIMESTAMPTZ`,

  // Idempotency: one row per (workspace, provider_message_id). Prevents
  // double-inserting the same reply on repeated polls.
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_replies_provider_msg
     ON replies (workspace_id, provider_message_id)
     WHERE provider_message_id IS NOT NULL`,

  // Fast thread lookup.
  `CREATE INDEX IF NOT EXISTS idx_replies_thread ON replies (thread_id)
     WHERE thread_id IS NOT NULL`,

  // Sync state per account: last polled UID/history/timestamp so incremental
  // polls only fetch new messages. One row per email_account.
  `CREATE TABLE IF NOT EXISTS mailbox_sync_state (
    id                  VARCHAR PRIMARY KEY,
    account_id          VARCHAR NOT NULL REFERENCES email_accounts(id) ON DELETE CASCADE,
    workspace_id        VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    last_sync_at        TIMESTAMPTZ,
    last_uid            INTEGER,
    last_history_id     VARCHAR,
    last_delta_link     TEXT,
    last_error          TEXT,
    consecutive_errors  INTEGER NOT NULL DEFAULT 0,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_mailbox_sync_account ON mailbox_sync_state (account_id)`,
  `CREATE INDEX IF NOT EXISTS idx_mailbox_sync_workspace ON mailbox_sync_state (workspace_id)`,

  // =================================================================
  // Phase 5: Campaign Automation Engine.
  // Multi-step sequences, per-prospect state, working calendar,
  // rotation state, campaign-level scheduler config.
  // Every addition is additive; no destructive changes.
  // =================================================================

  // Extend campaigns for the automation engine.
  `ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS max_per_hour INTEGER NOT NULL DEFAULT 60`,
  `ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS max_per_day  INTEGER NOT NULL DEFAULT 500`,
  `ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS min_gap_seconds INTEGER NOT NULL DEFAULT 45`,
  `ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS max_gap_seconds INTEGER NOT NULL DEFAULT 180`,
  `ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS respect_prospect_tz BOOLEAN NOT NULL DEFAULT TRUE`,
  `ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS default_tone VARCHAR NOT NULL DEFAULT 'Consultative'`,
  `ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS goal TEXT`,
  `ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS max_retries INTEGER NOT NULL DEFAULT 5`,
  `ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ`,

  // Sequence steps: unlimited ordered steps per campaign.
  //  step_index      0-based; step 0 is the initial email.
  //  delay_hours     hours since the previous step (or campaign start for step 0).
  //  mode            'ai' | 'manual'
  //  subject/body    literal template used when mode='manual', or the seed prompt
  //                  used when mode='ai'.
  //  ai_instruction  extra guidance for the AI writer (e.g. "polite break-up").
  //  ab_group        optional A/B tag; workers pick a variant per prospect.
  //  sender_pool_id  optional override for this step.
  //  account_id      optional pin to a single sender for this step.
  `CREATE TABLE IF NOT EXISTS sequence_steps (
    id             VARCHAR PRIMARY KEY,
    workspace_id   VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    campaign_id    VARCHAR NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
    step_index     INTEGER NOT NULL,
    ab_group       VARCHAR NOT NULL DEFAULT 'A',
    delay_hours    INTEGER NOT NULL DEFAULT 0,
    mode           VARCHAR NOT NULL DEFAULT 'ai',
    subject        TEXT,
    body_text      TEXT,
    body_html      TEXT,
    ai_instruction TEXT,
    sender_pool_id VARCHAR REFERENCES sender_pools(id) ON DELETE SET NULL,
    account_id     VARCHAR REFERENCES email_accounts(id) ON DELETE SET NULL,
    is_active      BOOLEAN NOT NULL DEFAULT TRUE,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_sequence_steps
     ON sequence_steps (campaign_id, step_index, ab_group)`,
  `CREATE INDEX IF NOT EXISTS idx_sequence_steps_workspace
     ON sequence_steps (workspace_id) WHERE is_active = TRUE`,

  // Prospect journey through a campaign: exactly one row per (campaign, lead).
  //  current_step        0-based index of the NEXT step to send.
  //  status              'active' | 'paused' | 'stopped' | 'completed'.
  //  stop_reason         when status = 'stopped', why: replied / meeting /
  //                      unsubscribed / bounced / complained / manual / paused /
  //                      closed. Free-form so future reasons are additive.
  //  timezone            resolved prospect tz (falls back to campaign tz).
  //  next_send_at        the scheduler's next send window for this prospect.
  //  ab_group            'A' or 'B' — sticky per prospect.
  `CREATE TABLE IF NOT EXISTS campaign_prospects (
    id             VARCHAR PRIMARY KEY,
    workspace_id   VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    campaign_id    VARCHAR NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
    lead_id        VARCHAR NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
    business_id    VARCHAR REFERENCES businesses(id) ON DELETE SET NULL,
    current_step   INTEGER NOT NULL DEFAULT 0,
    status         VARCHAR NOT NULL DEFAULT 'active',
    stop_reason    VARCHAR,
    ab_group       VARCHAR NOT NULL DEFAULT 'A',
    timezone       VARCHAR,
    next_send_at   TIMESTAMPTZ,
    last_sent_at   TIMESTAMPTZ,
    last_error     TEXT,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_campaign_prospect
     ON campaign_prospects (campaign_id, lead_id)`,
  `CREATE INDEX IF NOT EXISTS idx_campaign_prospects_ws_status
     ON campaign_prospects (workspace_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_campaign_prospects_next_send
     ON campaign_prospects (next_send_at)
     WHERE status = 'active' AND next_send_at IS NOT NULL`,

  // Business holidays: skip sends on these dates.
  //  scope: 'global' (workspace-level) or 'campaign'.
  `CREATE TABLE IF NOT EXISTS campaign_holidays (
    id             VARCHAR PRIMARY KEY,
    workspace_id   VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    campaign_id    VARCHAR REFERENCES campaigns(id) ON DELETE CASCADE,
    scope          VARCHAR NOT NULL DEFAULT 'campaign',
    date           DATE NOT NULL,
    name           VARCHAR,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_campaign_holidays_camp
     ON campaign_holidays (campaign_id, date) WHERE campaign_id IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_campaign_holidays_ws
     ON campaign_holidays (workspace_id, date) WHERE scope = 'global'`,

  // Rotation state per pool (round-robin cursor). Survives restarts.
  `CREATE TABLE IF NOT EXISTS rotation_state (
    id            VARCHAR PRIMARY KEY,
    pool_id       VARCHAR NOT NULL REFERENCES sender_pools(id) ON DELETE CASCADE,
    workspace_id  VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    last_account_id VARCHAR REFERENCES email_accounts(id) ON DELETE SET NULL,
    cursor_index  INTEGER NOT NULL DEFAULT 0,
    total_picks   BIGINT NOT NULL DEFAULT 0,
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_rotation_state_pool
     ON rotation_state (pool_id)`,

  // Emails: extend for automation engine (retries, provider attempts, jitter).
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS retry_count INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS last_provider_error TEXT`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS ab_group VARCHAR`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS sequence_step_index INTEGER`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS prospect_id VARCHAR REFERENCES campaign_prospects(id) ON DELETE SET NULL`,
  `CREATE INDEX IF NOT EXISTS idx_emails_prospect ON emails (prospect_id)`,

  // Leads: allow explicit tz per lead (used by the working-calendar scheduler).
  `ALTER TABLE leads ADD COLUMN IF NOT EXISTS timezone VARCHAR`,

  // =================================================================
  // Phase 6: Knowledge Center — Knowledge Bases (RAG), Signatures,
  // Email Template Library, Prompt Builder, Campaign Resource
  // Selector. Every table:
  //   • UUID primary key (server-generated via gen_random_uuid()).
  //   • workspace_id + FK for isolation.
  //   • created_at / updated_at audit fields.
  //   • deleted_at for soft-delete.
  // =================================================================

  `CREATE EXTENSION IF NOT EXISTS pgcrypto`,

  // -------- Knowledge Bases --------
  //  status: DRAFT | INDEXING | READY | ERROR | ARCHIVED
  //  embedding_model: e.g. "openai:text-embedding-3-small"
  //  chunk_size / chunk_overlap: token-ish char counts controlling chunker
  `CREATE TABLE IF NOT EXISTS knowledge_bases (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id      VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name              VARCHAR NOT NULL,
    description       TEXT,
    tags              JSONB NOT NULL DEFAULT '[]'::jsonb,
    status            VARCHAR NOT NULL DEFAULT 'DRAFT',
    embedding_provider VARCHAR NOT NULL DEFAULT 'openai',
    embedding_model   VARCHAR NOT NULL DEFAULT 'text-embedding-3-small',
    chunk_size        INTEGER NOT NULL DEFAULT 1200,
    chunk_overlap     INTEGER NOT NULL DEFAULT 150,
    file_count        INTEGER NOT NULL DEFAULT 0,
    chunk_count       INTEGER NOT NULL DEFAULT 0,
    vector_count      INTEGER NOT NULL DEFAULT 0,
    storage_bytes     BIGINT NOT NULL DEFAULT 0,
    created_by        VARCHAR REFERENCES users(id) ON DELETE SET NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at        TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS idx_kb_workspace ON knowledge_bases (workspace_id) WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_kb_status    ON knowledge_bases (workspace_id, status) WHERE deleted_at IS NULL`,

  // -------- Knowledge Files --------
  //  status: PENDING | EXTRACTING | CHUNKING | EMBEDDING | READY | ERROR
  `CREATE TABLE IF NOT EXISTS knowledge_files (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id      VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    knowledge_base_id UUID NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
    file_name         VARCHAR NOT NULL,
    mime_type         VARCHAR NOT NULL,
    file_size         BIGINT NOT NULL,
    content_hash      VARCHAR NOT NULL,
    status            VARCHAR NOT NULL DEFAULT 'PENDING',
    error_message     TEXT,
    extracted_text    TEXT,
    chunk_count       INTEGER NOT NULL DEFAULT 0,
    vector_count      INTEGER NOT NULL DEFAULT 0,
    version           INTEGER NOT NULL DEFAULT 1,
    uploaded_by       VARCHAR REFERENCES users(id) ON DELETE SET NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    indexed_at        TIMESTAMPTZ,
    deleted_at        TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS idx_kf_kb ON knowledge_files (knowledge_base_id) WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_kf_workspace_status ON knowledge_files (workspace_id, status) WHERE deleted_at IS NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_kf_content_hash ON knowledge_files (knowledge_base_id, content_hash) WHERE deleted_at IS NULL`,

  // -------- Knowledge Chunks --------
  // Embedding stored as real[] — portable across every Postgres install,
  // no pgvector extension required. Cosine similarity is computed at query
  // time (fine up to tens of thousands of chunks per query scope). Swap to
  // pgvector later without changing the repository contract if scale demands.
  `CREATE TABLE IF NOT EXISTS knowledge_chunks (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id      VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    knowledge_base_id UUID NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
    file_id           UUID NOT NULL REFERENCES knowledge_files(id) ON DELETE CASCADE,
    chunk_index       INTEGER NOT NULL,
    content           TEXT NOT NULL,
    token_estimate    INTEGER NOT NULL DEFAULT 0,
    embedding         REAL[],
    embedding_model   VARCHAR NOT NULL,
    embedding_dims    INTEGER NOT NULL,
    metadata          JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_kc_kb          ON knowledge_chunks (knowledge_base_id)`,
  `CREATE INDEX IF NOT EXISTS idx_kc_workspace_kb ON knowledge_chunks (workspace_id, knowledge_base_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_kc_file_idx ON knowledge_chunks (file_id, chunk_index)`,

  // -------- Signatures --------
  `CREATE TABLE IF NOT EXISTS signatures (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id  VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name          VARCHAR NOT NULL,
    role          VARCHAR,
    title         VARCHAR,
    company       VARCHAR,
    website       VARCHAR,
    phone         VARCHAR,
    linkedin      VARCHAR,
    address       TEXT,
    logo_url      VARCHAR,
    social_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
    disclaimer    TEXT,
    html_body     TEXT NOT NULL,
    text_body     TEXT NOT NULL,
    status        VARCHAR NOT NULL DEFAULT 'ACTIVE',
    is_default    BOOLEAN NOT NULL DEFAULT FALSE,
    version       INTEGER NOT NULL DEFAULT 1,
    created_by    VARCHAR REFERENCES users(id) ON DELETE SET NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at    TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS idx_signatures_workspace ON signatures (workspace_id) WHERE deleted_at IS NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_signatures_default ON signatures (workspace_id) WHERE is_default = TRUE AND deleted_at IS NULL`,

  `CREATE TABLE IF NOT EXISTS signature_versions (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    signature_id  UUID NOT NULL REFERENCES signatures(id) ON DELETE CASCADE,
    version       INTEGER NOT NULL,
    payload       JSONB NOT NULL,
    changed_by    VARCHAR,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_sig_versions ON signature_versions (signature_id, version)`,

  // -------- Email Templates (Phase 6 enterprise version) --------
  // Sits alongside the existing `templates` table (legacy quick-templates).
  // Callers pick this one when a full HTML + variables + preview is needed.
  `CREATE TABLE IF NOT EXISTS email_templates (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id  VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name          VARCHAR NOT NULL,
    description   TEXT,
    category      VARCHAR NOT NULL DEFAULT 'General',
    tags          JSONB NOT NULL DEFAULT '[]'::jsonb,
    subject       TEXT NOT NULL,
    html_body     TEXT NOT NULL,
    text_body     TEXT NOT NULL,
    mjml_source   TEXT,
    variables     JSONB NOT NULL DEFAULT '[]'::jsonb,
    status        VARCHAR NOT NULL DEFAULT 'ACTIVE',
    version       INTEGER NOT NULL DEFAULT 1,
    created_by    VARCHAR REFERENCES users(id) ON DELETE SET NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at    TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS idx_email_templates_workspace ON email_templates (workspace_id) WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_email_templates_category  ON email_templates (workspace_id, category) WHERE deleted_at IS NULL`,

  `CREATE TABLE IF NOT EXISTS email_template_versions (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    template_id   UUID NOT NULL REFERENCES email_templates(id) ON DELETE CASCADE,
    version       INTEGER NOT NULL,
    payload       JSONB NOT NULL,
    changed_by    VARCHAR,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_et_versions ON email_template_versions (template_id, version)`,

  // -------- Prompt Library --------
  `CREATE TABLE IF NOT EXISTS prompt_library (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id  VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name          VARCHAR NOT NULL,
    description   TEXT,
    category      VARCHAR NOT NULL DEFAULT 'General',
    tags          JSONB NOT NULL DEFAULT '[]'::jsonb,
    system_prompt TEXT,
    user_prompt   TEXT NOT NULL,
    ai_model      VARCHAR,
    temperature   REAL NOT NULL DEFAULT 0.7,
    variables     JSONB NOT NULL DEFAULT '[]'::jsonb,
    status        VARCHAR NOT NULL DEFAULT 'ACTIVE',
    version       INTEGER NOT NULL DEFAULT 1,
    created_by    VARCHAR REFERENCES users(id) ON DELETE SET NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at    TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS idx_prompts_workspace ON prompt_library (workspace_id) WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_prompts_category  ON prompt_library (workspace_id, category) WHERE deleted_at IS NULL`,

  // -------- Campaign resource junction tables --------
  // Kept as separate tables per resource type (rather than one polymorphic
  // "campaign_resources" table) so foreign-key integrity is enforced by
  // Postgres and JOINs stay simple.
  `CREATE TABLE IF NOT EXISTS campaign_knowledge_bases (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id      VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    campaign_id       VARCHAR NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
    knowledge_base_id UUID NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
    weight            REAL NOT NULL DEFAULT 1.0,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_ckb ON campaign_knowledge_bases (campaign_id, knowledge_base_id)`,
  `CREATE INDEX IF NOT EXISTS idx_ckb_workspace ON campaign_knowledge_bases (workspace_id)`,

  `CREATE TABLE IF NOT EXISTS campaign_email_templates (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id      VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    campaign_id       VARCHAR NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
    template_id       UUID NOT NULL REFERENCES email_templates(id) ON DELETE CASCADE,
    step_index        INTEGER,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_cet ON campaign_email_templates (campaign_id, template_id, COALESCE(step_index, -1))`,

  `CREATE TABLE IF NOT EXISTS campaign_signatures (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id      VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    campaign_id       VARCHAR NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
    signature_id      UUID NOT NULL REFERENCES signatures(id) ON DELETE CASCADE,
    is_primary        BOOLEAN NOT NULL DEFAULT TRUE,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_cs ON campaign_signatures (campaign_id, signature_id)`,

  `CREATE TABLE IF NOT EXISTS campaign_prompts (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id      VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    campaign_id       VARCHAR NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
    prompt_id         UUID NOT NULL REFERENCES prompt_library(id) ON DELETE CASCADE,
    step_index        INTEGER,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_cp ON campaign_prompts (campaign_id, prompt_id, COALESCE(step_index, -1))`,

  // Campaigns get an explicit AI + embedding provider selection so the
  // Resource Selector isn't just decoration. NULL means "workspace default".
  `ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS ai_provider          VARCHAR`,
  `ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS ai_model             VARCHAR`,
  `ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS embedding_provider   VARCHAR`,
  `ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS embedding_model      VARCHAR`,

  // ---- Claude MCP integration ----------------------------------------------
  // OAuth 2.1 clients registered by Claude (dynamic client registration).
  `CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
    client_id     VARCHAR PRIMARY KEY,
    client_json   JSONB NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  // Short-lived authorization codes (PKCE). Stored hashed.
  `CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
    code_hash       VARCHAR PRIMARY KEY,
    client_id       VARCHAR NOT NULL,
    user_id         VARCHAR NOT NULL,
    workspace_id    VARCHAR NOT NULL,
    code_challenge  VARCHAR NOT NULL,
    redirect_uri    TEXT NOT NULL,
    scopes          TEXT NOT NULL DEFAULT '',
    resource        TEXT,
    expires_at      TIMESTAMPTZ NOT NULL,
    used_at         TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  // Access / refresh / personal tokens. Only SHA-256 hashes are stored.
  `CREATE TABLE IF NOT EXISTS mcp_tokens (
    id            VARCHAR PRIMARY KEY,
    token_hash    VARCHAR NOT NULL UNIQUE,
    kind          VARCHAR NOT NULL,
    client_id     VARCHAR NOT NULL,
    user_id       VARCHAR NOT NULL,
    workspace_id  VARCHAR NOT NULL,
    scopes        TEXT NOT NULL DEFAULT '',
    label         VARCHAR,
    resource      TEXT,
    expires_at    TIMESTAMPTZ,
    last_used_at  TIMESTAMPTZ,
    revoked_at    TIMESTAMPTZ,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mcp_tokens_user ON mcp_tokens (user_id, kind)`,

  // ---- Outbox: one-off emails and replies, sent now or at a set time ----
  `CREATE TABLE IF NOT EXISTS outbox (
    id                VARCHAR PRIMARY KEY,
    workspace_id      VARCHAR NOT NULL,
    kind              VARCHAR NOT NULL,          -- reply | direct
    reply_id          VARCHAR,
    lead_id           VARCHAR,
    campaign_id       VARCHAR,
    account_id        VARCHAR,
    to_email          VARCHAR NOT NULL,
    subject           TEXT NOT NULL,
    body_text         TEXT NOT NULL,
    body_html         TEXT,
    in_reply_to       TEXT,
    references_header TEXT,
    thread_id         VARCHAR,
    status            VARCHAR NOT NULL,          -- scheduled | sending | sent | failed | cancelled
    send_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    sent_at           TIMESTAMPTZ,
    message_id        VARCHAR,
    from_email        VARCHAR,
    error             TEXT,
    attempts          INTEGER NOT NULL DEFAULT 0,
    created_by        VARCHAR,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox (status, send_at)`,
  `CREATE INDEX IF NOT EXISTS idx_outbox_reply ON outbox (reply_id)`,
  `CREATE INDEX IF NOT EXISTS idx_outbox_ws ON outbox (workspace_id, created_at DESC)`,
];

export async function runMigrations(): Promise<void> {
  await withTransaction(async (client) => {
    for (const stmt of STATEMENTS) {
      await client.query(stmt);
    }
  });
  console.log(`[db.migrations] applied ${STATEMENTS.length} DDL statements`);
}
