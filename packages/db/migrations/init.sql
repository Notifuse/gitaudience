CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS btree_gin;
--> statement-breakpoint
CREATE TABLE "api_tokens" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "api_tokens_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"project_id" integer NOT NULL,
	"name" text NOT NULL,
	"prefix" text NOT NULL,
	"hash" text NOT NULL,
	"scope" text NOT NULL,
	"created_by" integer NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "api_tokens_id_project_id_key" UNIQUE("id","project_id"),
	CONSTRAINT "api_tokens_scope_check" CHECK ("api_tokens"."scope" IN ('agent', 'read'))
);
--> statement-breakpoint
CREATE TABLE "invitations" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "invitations_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"email" text NOT NULL,
	"role" text NOT NULL,
	"invited_by" integer NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"accepted_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "invitations_email_lower" CHECK ("invitations"."email" = lower("invitations"."email")),
	CONSTRAINT "invitations_role_check" CHECK ("invitations"."role" IN ('owner', 'member'))
);
--> statement-breakpoint
CREATE TABLE "login_codes" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "login_codes_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"email" text NOT NULL,
	"kind" text NOT NULL,
	"secret_hmac" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"consumed_at" timestamp with time zone,
	"ip" text,
	CONSTRAINT "login_codes_email_lower" CHECK ("login_codes"."email" = lower("login_codes"."email")),
	CONSTRAINT "login_codes_kind_check" CHECK ("login_codes"."kind" IN ('code', 'link')),
	CONSTRAINT "login_codes_attempts_check" CHECK ("login_codes"."attempts" BETWEEN 0 AND 5)
);
--> statement-breakpoint
CREATE TABLE "members" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "members_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"email" text NOT NULL,
	"role" text NOT NULL,
	"is_root" boolean DEFAULT false NOT NULL,
	"locale" text,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_login_at" timestamp with time zone,
	CONSTRAINT "members_email_key" UNIQUE("email"),
	CONSTRAINT "members_email_lower" CHECK ("members"."email" = lower("members"."email")),
	CONSTRAINT "members_role_check" CHECK ("members"."role" IN ('owner', 'member')),
	CONSTRAINT "members_locale_check" CHECK ("members"."locale" IN ('en', 'fr', 'de', 'es', 'pt-BR', 'zh-CN')),
	CONSTRAINT "members_status_check" CHECK ("members"."status" IN ('active', 'removed'))
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "sessions_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"token_hash" text NOT NULL,
	"member_id" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "companies" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "companies_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"project_id" integer NOT NULL,
	"domain" text,
	"name_key" text,
	"key" text GENERATED ALWAYS AS (coalesce(domain, 'name:' || name_key)) STORED NOT NULL,
	"name" text NOT NULL,
	"facts" jsonb DEFAULT '{}' NOT NULL,
	"profile_scores" jsonb DEFAULT '{}' NOT NULL,
	"person_count" integer NOT NULL,
	"enriched_count" integer NOT NULL,
	"computed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "companies_domain_or_name_key" CHECK (("companies"."domain" IS NULL) <> ("companies"."name_key" IS NULL)),
	CONSTRAINT "companies_counts_check" CHECK ("companies"."person_count" > 0 AND "companies"."enriched_count" >= 0 AND "companies"."enriched_count" <= "companies"."person_count")
);
--> statement-breakpoint
CREATE TABLE "alerts" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "alerts_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"project_id" integer,
	"github_app_id" integer,
	"kind" text NOT NULL,
	"key" text NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"first_at" timestamp with time zone NOT NULL,
	"last_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "alerts_scope_xor" CHECK (("alerts"."project_id" IS NULL) <> ("alerts"."github_app_id" IS NULL)),
	CONSTRAINT "alerts_kind_check" CHECK ("alerts"."kind" IN ('sync_incomplete', 'repo_inaccessible', 'repo_private', 'installation_not_selected', 'installation_suspended', 'manifest_failed', 'repo_lookup_failed'))
);
--> statement-breakpoint
CREATE TABLE "compare_repos" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "compare_repos_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"project_id" integer NOT NULL,
	"github_id" bigint,
	"github_repo_id" integer,
	"full_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "github_apps" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "github_apps_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"owner_github_id" bigint,
	"owner_login" text NOT NULL,
	"owner_type" text NOT NULL,
	"status" text NOT NULL,
	"exchange_started_at" timestamp with time zone,
	"app_id" bigint,
	"slug" text,
	"client_id" text,
	"client_secret" text,
	"private_key" text,
	"webhook_secret" text,
	"admin_token" text,
	"permissions" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "github_apps_owner_type_check" CHECK ("github_apps"."owner_type" IN ('organization', 'user')),
	CONSTRAINT "github_apps_status_check" CHECK ("github_apps"."status" IN ('exchanging', 'ready', 'failed')),
	CONSTRAINT "github_apps_exchange_started_at" CHECK (("github_apps"."status" = 'exchanging') = ("github_apps"."exchange_started_at" IS NOT NULL)),
	CONSTRAINT "github_apps_ready_complete" CHECK ("github_apps"."status" <> 'ready' OR ("github_apps"."owner_github_id" IS NOT NULL AND "github_apps"."app_id" IS NOT NULL AND "github_apps"."slug" IS NOT NULL AND "github_apps"."private_key" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "github_installations" (
	"installation_id" bigint PRIMARY KEY NOT NULL,
	"github_app_id" integer NOT NULL,
	"account_github_id" bigint NOT NULL,
	"account_login" text NOT NULL,
	"repository_selection" text NOT NULL,
	"suspended_at" timestamp with time zone,
	"repositories" jsonb DEFAULT '[]'::jsonb NOT NULL,
	CONSTRAINT "github_installations_selection_check" CHECK ("github_installations"."repository_selection" IN ('all', 'selected'))
);
--> statement-breakpoint
CREATE TABLE "github_repos" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "github_repos_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"github_id" bigint NOT NULL,
	"full_name" text NOT NULL,
	"description" text,
	"topics" text[] DEFAULT '{}' NOT NULL,
	"stargazer_count" integer DEFAULT 0 NOT NULL,
	"is_hidden" boolean DEFAULT false NOT NULL,
	"meta_updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "instance_settings" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"name" text,
	"github_points_per_hour" integer,
	"repo_counts_refreshed_at" timestamp with time zone,
	"fixture" jsonb,
	"employer_key_version" smallint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "instance_settings_single_row" CHECK ("instance_settings"."id"),
	CONSTRAINT "instance_settings_github_points_per_hour_check" CHECK ("instance_settings"."github_points_per_hour" IS NULL OR "instance_settings"."github_points_per_hour" > 0)
);
--> statement-breakpoint
CREATE TABLE "enrichments" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "enrichments_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"project_id" integer NOT NULL,
	"person_id" integer NOT NULL,
	"lock_id" uuid NOT NULL,
	"token_id" integer,
	"created_at" timestamp with time zone NOT NULL,
	"config_version" integer NOT NULL,
	"profile_versions" jsonb NOT NULL,
	"model_declared" text,
	"payload" jsonb NOT NULL,
	"crawl_dossier" jsonb NOT NULL,
	"agent_review" text,
	"server_review" text,
	"review_state" text NOT NULL,
	"reviewed_by" integer,
	"reviewed_at" timestamp with time zone,
	CONSTRAINT "enrichments_id_person_id_key" UNIQUE("id","person_id"),
	CONSTRAINT "enrichments_review_state_check" CHECK ("enrichments"."review_state" IN ('ok', 'to_review', 'validated', 'hidden')),
	CONSTRAINT "enrichments_profile_versions_check" CHECK (jsonb_typeof("enrichments"."profile_versions") = 'object')
);
--> statement-breakpoint
CREATE TABLE "labels" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" integer NOT NULL,
	"label" text NOT NULL,
	CONSTRAINT "labels_label_length" CHECK (char_length("labels"."label") BETWEEN 1 AND 40)
);
--> statement-breakpoint
CREATE TABLE "lock_dossiers" (
	"person_id" integer PRIMARY KEY NOT NULL,
	"lock_id" uuid NOT NULL,
	"crawl_dossier" jsonb NOT NULL,
	"saved_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "locks" (
	"person_id" integer PRIMARY KEY NOT NULL,
	"project_id" integer NOT NULL,
	"lock_id" uuid NOT NULL,
	"token_id" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"refusals" smallint DEFAULT 0 NOT NULL,
	"status" text NOT NULL,
	"config_version" integer,
	"profile_versions" jsonb NOT NULL,
	"crawl_capability_hash" "bytea" NOT NULL,
	"decide_capability_hash" "bytea" NOT NULL,
	"tools_seen" smallint DEFAULT 0 NOT NULL,
	"mcp_server_name_revision" integer NOT NULL,
	CONSTRAINT "locks_person_id_lock_id_key" UNIQUE("person_id","lock_id"),
	CONSTRAINT "locks_status_check" CHECK ("locks"."status" IN ('active', 'saved', 'skipped', 'failed')),
	CONSTRAINT "locks_refusals_range" CHECK ("locks"."refusals" BETWEEN 0 AND 3),
	CONSTRAINT "locks_profile_versions_check" CHECK (jsonb_typeof("locks"."profile_versions") = 'object'),
	CONSTRAINT "locks_crawl_capability_hash_length" CHECK (octet_length("locks"."crawl_capability_hash") = 32),
	CONSTRAINT "locks_decide_capability_hash_length" CHECK (octet_length("locks"."decide_capability_hash") = 32),
	CONSTRAINT "locks_tools_seen_range" CHECK ("locks"."tools_seen" BETWEEN 0 AND 7)
);
--> statement-breakpoint
CREATE TABLE "people" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "people_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"project_id" integer NOT NULL,
	"github_id" bigint NOT NULL,
	"login" text NOT NULL,
	"name" text,
	"bio" text,
	"company" text,
	"blog" text,
	"location" text,
	"twitter" text,
	"followers" integer DEFAULT 0 NOT NULL,
	"public_repos" integer DEFAULT 0 NOT NULL,
	"github_created_at" timestamp with time zone,
	"languages" text[] DEFAULT '{}' NOT NULL,
	"orgs" text[] DEFAULT '{}' NOT NULL,
	"orgs_read_at" timestamp with time zone,
	"repos" jsonb DEFAULT '[]' NOT NULL,
	"repos_read_at" timestamp with time zone,
	"email" text,
	"country_code" text,
	"city" text,
	"location_state" text,
	"company_key" text,
	"suspect_auto" boolean DEFAULT false NOT NULL,
	"suspect_override" boolean,
	"suspect_effective" boolean GENERATED ALWAYS AS (coalesce(suspect_override, suspect_auto)) STORED NOT NULL,
	"suspect_reasons" text[] DEFAULT '{}' NOT NULL,
	"in_audience" boolean DEFAULT false NOT NULL,
	"first_starred_at" timestamp with time zone NOT NULL,
	"gone_at" timestamp with time zone,
	"profile_updated_at" timestamp with time zone,
	"enrich_state" text DEFAULT 'pending' NOT NULL,
	"pending_reason" text DEFAULT 'new',
	"queue_rank" smallint GENERATED ALWAYS AS (CASE pending_reason WHEN 'new' THEN 0 WHEN 'relaunch' THEN 1 WHEN 'profile_changed' THEN 2 WHEN 'requalify' THEN 3 END) STORED,
	"queue_at" timestamp with time zone NOT NULL,
	"skip_reason" text,
	"current_enrichment_id" bigint,
	"enrichment_counted" boolean DEFAULT false NOT NULL,
	"processed" boolean GENERATED ALWAYS AS (enrichment_counted OR enrich_state <> 'pending' OR current_enrichment_id IS NOT NULL OR overrides <> '{}'::jsonb) STORED NOT NULL,
	"overrides" jsonb DEFAULT '{}' NOT NULL,
	"calibration" boolean DEFAULT false NOT NULL,
	"search_tsv" "tsvector" GENERATED ALWAYS AS (to_tsvector('simple'::regconfig, coalesce(login, '') || ' ' || coalesce(name, '') || ' ' || coalesce(bio, '') || ' ' || coalesce(company, ''))) STORED,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "people_id_project_id_key" UNIQUE("id","project_id"),
	CONSTRAINT "people_email_lower" CHECK ("people"."email" = lower("people"."email")),
	CONSTRAINT "people_enrich_state_check" CHECK ("people"."enrich_state" IN ('pending', 'done', 'to_review', 'skipped', 'error')),
	CONSTRAINT "people_pending_reason_check" CHECK ("people"."pending_reason" IN ('new', 'relaunch', 'profile_changed', 'requalify')),
	CONSTRAINT "people_pending_reason_iff_pending" CHECK (("people"."enrich_state" = 'pending') = ("people"."pending_reason" IS NOT NULL)),
	CONSTRAINT "people_skip_reason_check" CHECK ("people"."skip_reason" IN ('no_public_info', 'not_a_person', 'unreachable', 'review_hidden')),
	CONSTRAINT "people_skip_reason_iff_skipped" CHECK (("people"."enrich_state" = 'skipped') = ("people"."skip_reason" IS NOT NULL)),
	CONSTRAINT "people_repos_check" CHECK (jsonb_typeof("people"."repos") = 'array')
);
--> statement-breakpoint
CREATE TABLE "person_emails" (
	"person_id" integer NOT NULL,
	"project_id" integer NOT NULL,
	"email_norm" text NOT NULL,
	"from_github" boolean DEFAULT false NOT NULL,
	"crawl_source_url" text,
	"enrichment_id" bigint,
	"removed_by" integer,
	"removed_at" timestamp with time zone,
	"first_seen_at" timestamp with time zone NOT NULL,
	CONSTRAINT "person_emails_pkey" PRIMARY KEY("person_id","email_norm"),
	CONSTRAINT "person_emails_email_norm_lower" CHECK ("person_emails"."email_norm" = lower("person_emails"."email_norm")),
	CONSTRAINT "person_emails_origin" CHECK ("person_emails"."from_github" OR "person_emails"."crawl_source_url" IS NOT NULL OR "person_emails"."removed_at" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "person_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "person_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"person_id" integer NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"actor" integer,
	"detail" jsonb DEFAULT '{}' NOT NULL,
	CONSTRAINT "person_events_kind_check" CHECK ("person_events"."kind" IN ('profile_changed', 'enriched', 'skipped', 'failed', 'validated', 'hidden', 'relaunched', 'overridden', 'override_removed', 'suspect_marked', 'email_removed', 'enrichment_trimmed'))
);
--> statement-breakpoint
CREATE TABLE "person_fact_values" (
	"person_id" integer NOT NULL,
	"project_id" integer NOT NULL,
	"fact_key" text NOT NULL,
	"fact_type" text NOT NULL,
	"scope" text NOT NULL,
	"value_norm" text NOT NULL,
	"value_display" text NOT NULL,
	"position" smallint DEFAULT 0 NOT NULL,
	"employer_key" text,
	CONSTRAINT "person_fact_values_pkey" PRIMARY KEY("person_id","fact_key","value_norm"),
	CONSTRAINT "person_fact_values_fact_type_check" CHECK ("person_fact_values"."fact_type" IN ('bool', 'text', 'choice', 'multi', 'list')),
	CONSTRAINT "person_fact_values_scope_check" CHECK ("person_fact_values"."scope" IN ('person', 'company')),
	CONSTRAINT "person_fact_values_employer_key_company" CHECK ("person_fact_values"."scope" = 'company' OR "person_fact_values"."employer_key" IS NULL)
);
--> statement-breakpoint
CREATE TABLE "person_facts" (
	"person_id" integer PRIMARY KEY NOT NULL,
	"project_id" integer NOT NULL,
	"in_audience" boolean NOT NULL,
	"suspect_effective" boolean NOT NULL,
	"gone" boolean NOT NULL,
	"first_starred_at" timestamp with time zone NOT NULL,
	"country_code" text,
	"employer_key" text,
	"employer_name" text,
	"facts" jsonb DEFAULT '{}' NOT NULL,
	"last_compare_starred_at" timestamp with time zone,
	"company_facts_pending" boolean DEFAULT false NOT NULL,
	"enrich_state" text NOT NULL,
	"config_version" integer,
	"enriched_at" timestamp with time zone,
	"shown" boolean GENERATED ALWAYS AS (enrich_state <> 'pending' OR enriched_at IS NOT NULL OR facts <> '{}'::jsonb OR employer_key IS NOT NULL) STORED NOT NULL,
	CONSTRAINT "person_facts_enrich_state_check" CHECK ("person_facts"."enrich_state" IN ('pending', 'done', 'to_review', 'skipped', 'error')),
	CONSTRAINT "person_facts_facts_check" CHECK (jsonb_typeof("person_facts"."facts") = 'object')
);
--> statement-breakpoint
CREATE TABLE "person_labels" (
	"person_id" integer NOT NULL,
	"project_id" integer NOT NULL,
	"label" text NOT NULL,
	CONSTRAINT "person_labels_pkey" PRIMARY KEY("person_id","label"),
	CONSTRAINT "person_labels_label_length" CHECK (char_length("person_labels"."label") BETWEEN 1 AND 40)
);
--> statement-breakpoint
CREATE TABLE "person_notes" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "person_notes_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"person_id" integer NOT NULL,
	"body" text NOT NULL,
	"updated_by" integer NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "person_profile_scores" (
	"person_id" integer NOT NULL,
	"project_id" integer NOT NULL,
	"profile_id" integer NOT NULL,
	"profile_version" integer NOT NULL,
	"enrichment_id" bigint,
	"level" text,
	"effective_level" text NOT NULL,
	"effective_level_rank" smallint GENERATED ALWAYS AS (CASE effective_level WHEN 'high' THEN 3 WHEN 'medium' THEN 2 WHEN 'low' THEN 1 ELSE 0 END) STORED,
	"effective_source" text NOT NULL,
	"reason" text,
	"scored_at" timestamp with time zone,
	CONSTRAINT "person_profile_scores_pkey" PRIMARY KEY("person_id","profile_id"),
	CONSTRAINT "person_profile_scores_level_check" CHECK ("person_profile_scores"."level" IN ('high', 'medium', 'low', 'unknown')),
	CONSTRAINT "person_profile_scores_effective_level_check" CHECK ("person_profile_scores"."effective_level" IN ('high', 'medium', 'low', 'unknown')),
	CONSTRAINT "person_profile_scores_effective_source_check" CHECK ("person_profile_scores"."effective_source" IN ('agent', 'override'))
);
--> statement-breakpoint
CREATE TABLE "saved_filters" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "saved_filters_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"project_id" integer NOT NULL,
	"name" text NOT NULL,
	"filter" jsonb NOT NULL,
	"created_by" integer NOT NULL,
	CONSTRAINT "saved_filters_filter_object" CHECK (jsonb_typeof("saved_filters"."filter") = 'object')
);
--> statement-breakpoint
CREATE TABLE "target_profile_versions" (
	"profile_id" integer NOT NULL,
	"version" integer NOT NULL,
	"name" text NOT NULL,
	"description" text NOT NULL,
	"focus" jsonb NOT NULL,
	"published_by" integer,
	"published_at" timestamp with time zone NOT NULL,
	CONSTRAINT "target_profile_versions_pkey" PRIMARY KEY("profile_id","version"),
	CONSTRAINT "target_profile_versions_focus_check" CHECK (CASE WHEN jsonb_typeof("target_profile_versions"."focus") = 'array' THEN jsonb_array_length("target_profile_versions"."focus") BETWEEN 1 AND 20 ELSE false END)
);
--> statement-breakpoint
CREATE TABLE "target_profiles" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "target_profiles_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"project_id" integer NOT NULL,
	"current_version" integer NOT NULL,
	"current_name" text NOT NULL,
	"display_order" smallint NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "target_profiles_id_project_id_key" UNIQUE("id","project_id"),
	CONSTRAINT "target_profiles_current_name_length" CHECK (char_length("target_profiles"."current_name") BETWEEN 1 AND 80)
);
--> statement-breakpoint
CREATE TABLE "config_versions" (
	"project_id" integer NOT NULL,
	"version" integer NOT NULL,
	"config" jsonb NOT NULL,
	"published_at" timestamp with time zone NOT NULL,
	"published_by" integer NOT NULL,
	CONSTRAINT "config_versions_pkey" PRIMARY KEY("project_id","version"),
	CONSTRAINT "config_versions_alternatives_check" CHECK ((jsonb_typeof("config_versions"."config"->'alternatives') = 'array') IS TRUE)
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "projects_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"slug" text NOT NULL,
	"github_repo_id" integer NOT NULL,
	"repo_owner_github_id" bigint NOT NULL,
	"repo_owner_login" text NOT NULL,
	"repo_full_name" text NOT NULL,
	"stargazer_count_api" integer,
	"onboarding_step" smallint DEFAULT 2 NOT NULL,
	"ai_goals" text[],
	"config_version" integer,
	"config_draft" jsonb,
	"config_draft_revision" integer DEFAULT 0 NOT NULL,
	"profiles_revision" integer DEFAULT 0 NOT NULL,
	"enrichment_phase" text DEFAULT 'calibration' NOT NULL,
	"calibration_seed" text,
	"enrichment_opened_at" timestamp with time zone,
	"mcp_server_name" text NOT NULL,
	"mcp_server_name_changed_at" timestamp with time zone,
	"mcp_server_name_revision" integer DEFAULT 0 NOT NULL,
	"subagent_tools_checked_at" timestamp with time zone,
	"subagent_mode" text,
	"subagent_tools_missing_at" timestamp with time zone,
	"highlighted_reports" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"agent_client" text DEFAULT 'claude' NOT NULL,
	CONSTRAINT "projects_slug_key" UNIQUE("slug"),
	CONSTRAINT "projects_slug_check" CHECK ("projects"."slug" ~ '^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$'),
	CONSTRAINT "projects_onboarding_step_check" CHECK ("projects"."onboarding_step" BETWEEN 2 AND 9),
	CONSTRAINT "projects_ai_goals_check" CHECK ("projects"."ai_goals" IS NULL OR "projects"."ai_goals" IN (ARRAY['customers'], ARRAY['traction'], ARRAY['community'], ARRAY['customers', 'traction'], ARRAY['customers', 'community'], ARRAY['traction', 'community'], ARRAY['customers', 'traction', 'community'])),
	CONSTRAINT "projects_enrichment_phase_check" CHECK ("projects"."enrichment_phase" IN ('calibration', 'open')),
	CONSTRAINT "projects_mcp_server_name_check" CHECK ("projects"."mcp_server_name" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,55}$' AND position('__' in "projects"."mcp_server_name") = 0),
	CONSTRAINT "projects_subagent_mode_check" CHECK ("projects"."subagent_mode" IN ('tools', 'fallback')),
	CONSTRAINT "projects_agent_client_check" CHECK ("projects"."agent_client" IN ('claude', 'codex', 'agy')),
	CONSTRAINT "projects_config_draft_alternatives_check" CHECK ("projects"."config_draft" IS NULL OR (jsonb_typeof("projects"."config_draft"->'alternatives') = 'array') IS TRUE)
);
--> statement-breakpoint
CREATE TABLE "audience_stars" (
	"project_id" integer NOT NULL,
	"person_id" integer NOT NULL,
	"repo_id" integer NOT NULL,
	"starred_at" timestamp with time zone NOT NULL,
	CONSTRAINT "audience_stars_person_id_repo_id_pk" PRIMARY KEY("person_id","repo_id")
);
--> statement-breakpoint
CREATE TABLE "excluded_people" (
	"project_id" integer NOT NULL,
	"github_id" bigint NOT NULL,
	"counted" boolean DEFAULT false NOT NULL,
	"window_starred_at" timestamp with time zone,
	"excluded_at" timestamp with time zone NOT NULL,
	"excluded_by" integer,
	CONSTRAINT "excluded_people_pkey" PRIMARY KEY("project_id","github_id")
);
--> statement-breakpoint
CREATE TABLE "starred_reads" (
	"person_id" integer PRIMARY KEY NOT NULL,
	"project_id" integer NOT NULL,
	"newest_starred_at" timestamp with time zone,
	"last_incremental_at" timestamp with time zone,
	"last_full_at" timestamp with time zone,
	"total_count" integer,
	"state" text DEFAULT 'pending' NOT NULL,
	"last_error_at" timestamp with time zone,
	CONSTRAINT "starred_reads_state_check" CHECK ("starred_reads"."state" IN ('pending', 'complete', 'capped', 'hidden'))
);
--> statement-breakpoint
CREATE TABLE "stars" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "stars_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"project_id" integer NOT NULL,
	"person_id" integer NOT NULL,
	"starred_at" timestamp with time zone NOT NULL,
	"removed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "sync_run_lots" (
	"run_id" integer NOT NULL,
	"lot" integer NOT NULL,
	"first_person_id" integer NOT NULL,
	"last_person_id" integer NOT NULL,
	"finished_at" timestamp with time zone,
	"failed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "sync_run_lots_run_id_lot_pk" PRIMARY KEY("run_id","lot"),
	CONSTRAINT "sync_run_lots_bounds" CHECK ("sync_run_lots"."first_person_id" <= "sync_run_lots"."last_person_id")
);
--> statement-breakpoint
CREATE TABLE "sync_runs" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "sync_runs_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"project_id" integer NOT NULL,
	"kind" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"status" text NOT NULL,
	"expected" integer,
	"done" integer DEFAULT 0 NOT NULL,
	"cost" integer DEFAULT 0 NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "sync_runs_kind_check" CHECK ("sync_runs"."kind" IN ('own_repo', 'starred_new', 'starred_incremental', 'starred_full', 'bulk')),
	CONSTRAINT "sync_runs_status_check" CHECK ("sync_runs"."status" IN ('running', 'complete', 'incomplete', 'failed')),
	CONSTRAINT "sync_runs_finished_iff_closed" CHECK (("sync_runs"."status" = 'running') = ("sync_runs"."finished_at" IS NULL))
);
--> statement-breakpoint
CREATE UNLOGGED TABLE "sync_seen" (
	"run_id" integer NOT NULL,
	"person_id" integer NOT NULL,
	"starred_at" timestamp with time zone NOT NULL,
	CONSTRAINT "sync_seen_run_id_person_id_pk" PRIMARY KEY("run_id","person_id")
);
--> statement-breakpoint
ALTER TABLE "api_tokens" ADD CONSTRAINT "api_tokens_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_tokens" ADD CONSTRAINT "api_tokens_created_by_members_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."members"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_invited_by_members_id_fk" FOREIGN KEY ("invited_by") REFERENCES "public"."members"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."members"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "companies" ADD CONSTRAINT "companies_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_github_app_id_github_apps_id_fk" FOREIGN KEY ("github_app_id") REFERENCES "public"."github_apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "compare_repos" ADD CONSTRAINT "compare_repos_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "compare_repos" ADD CONSTRAINT "compare_repos_github_repo_id_github_repos_id_fk" FOREIGN KEY ("github_repo_id") REFERENCES "public"."github_repos"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_installations" ADD CONSTRAINT "github_installations_github_app_id_github_apps_id_fk" FOREIGN KEY ("github_app_id") REFERENCES "public"."github_apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enrichments" ADD CONSTRAINT "enrichments_reviewed_by_members_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."members"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enrichments" ADD CONSTRAINT "enrichments_person_project_fk" FOREIGN KEY ("person_id","project_id") REFERENCES "public"."people"("id","project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enrichments" ADD CONSTRAINT "enrichments_token_project_fk" FOREIGN KEY ("token_id","project_id") REFERENCES "public"."api_tokens"("id","project_id") ON DELETE SET NULL ("token_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enrichments" ADD CONSTRAINT "enrichments_config_version_fk" FOREIGN KEY ("project_id","config_version") REFERENCES "public"."config_versions"("project_id","version") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "labels" ADD CONSTRAINT "labels_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lock_dossiers" ADD CONSTRAINT "lock_dossiers_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lock_dossiers" ADD CONSTRAINT "lock_dossiers_lock_fk" FOREIGN KEY ("person_id","lock_id") REFERENCES "public"."locks"("person_id","lock_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "locks" ADD CONSTRAINT "locks_person_project_fk" FOREIGN KEY ("person_id","project_id") REFERENCES "public"."people"("id","project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "locks" ADD CONSTRAINT "locks_token_project_fk" FOREIGN KEY ("token_id","project_id") REFERENCES "public"."api_tokens"("id","project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "locks" ADD CONSTRAINT "locks_config_version_fk" FOREIGN KEY ("project_id","config_version") REFERENCES "public"."config_versions"("project_id","version") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "people" ADD CONSTRAINT "people_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "people" ADD CONSTRAINT "people_current_enrichment_fk" FOREIGN KEY ("current_enrichment_id","id") REFERENCES "public"."enrichments"("id","person_id") ON DELETE SET NULL ("current_enrichment_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_emails" ADD CONSTRAINT "person_emails_removed_by_members_id_fk" FOREIGN KEY ("removed_by") REFERENCES "public"."members"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_emails" ADD CONSTRAINT "person_emails_person_project_fk" FOREIGN KEY ("person_id","project_id") REFERENCES "public"."people"("id","project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_emails" ADD CONSTRAINT "person_emails_enrichment_fk" FOREIGN KEY ("enrichment_id","person_id") REFERENCES "public"."enrichments"("id","person_id") ON DELETE SET NULL ("enrichment_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_events" ADD CONSTRAINT "person_events_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_events" ADD CONSTRAINT "person_events_actor_members_id_fk" FOREIGN KEY ("actor") REFERENCES "public"."members"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_fact_values" ADD CONSTRAINT "person_fact_values_person_project_fk" FOREIGN KEY ("person_id","project_id") REFERENCES "public"."people"("id","project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_facts" ADD CONSTRAINT "person_facts_person_project_fk" FOREIGN KEY ("person_id","project_id") REFERENCES "public"."people"("id","project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_labels" ADD CONSTRAINT "person_labels_person_project_fk" FOREIGN KEY ("person_id","project_id") REFERENCES "public"."people"("id","project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_notes" ADD CONSTRAINT "person_notes_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_notes" ADD CONSTRAINT "person_notes_updated_by_members_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."members"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_profile_scores" ADD CONSTRAINT "person_profile_scores_person_project_fk" FOREIGN KEY ("person_id","project_id") REFERENCES "public"."people"("id","project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_profile_scores" ADD CONSTRAINT "person_profile_scores_profile_version_fk" FOREIGN KEY ("profile_id","profile_version") REFERENCES "public"."target_profile_versions"("profile_id","version") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_profile_scores" ADD CONSTRAINT "person_profile_scores_profile_project_fk" FOREIGN KEY ("profile_id","project_id") REFERENCES "public"."target_profiles"("id","project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_profile_scores" ADD CONSTRAINT "person_profile_scores_enrichment_fk" FOREIGN KEY ("enrichment_id","person_id") REFERENCES "public"."enrichments"("id","person_id") ON DELETE SET NULL ("enrichment_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_filters" ADD CONSTRAINT "saved_filters_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_filters" ADD CONSTRAINT "saved_filters_created_by_members_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."members"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "target_profile_versions" ADD CONSTRAINT "target_profile_versions_profile_id_target_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."target_profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "target_profile_versions" ADD CONSTRAINT "target_profile_versions_published_by_members_id_fk" FOREIGN KEY ("published_by") REFERENCES "public"."members"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "target_profiles" ADD CONSTRAINT "target_profiles_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "target_profiles" ADD CONSTRAINT "target_profiles_current_version_fk" FOREIGN KEY ("id","current_version") REFERENCES "public"."target_profile_versions"("profile_id","version") ON DELETE no action ON UPDATE no action DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint
ALTER TABLE "config_versions" ADD CONSTRAINT "config_versions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "config_versions" ADD CONSTRAINT "config_versions_published_by_members_id_fk" FOREIGN KEY ("published_by") REFERENCES "public"."members"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_github_repo_id_github_repos_id_fk" FOREIGN KEY ("github_repo_id") REFERENCES "public"."github_repos"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_config_version_fk" FOREIGN KEY ("id","config_version") REFERENCES "public"."config_versions"("project_id","version") ON DELETE no action ON UPDATE no action DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint
ALTER TABLE "audience_stars" ADD CONSTRAINT "audience_stars_repo_id_github_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."github_repos"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audience_stars" ADD CONSTRAINT "audience_stars_person_project_fk" FOREIGN KEY ("person_id","project_id") REFERENCES "public"."people"("id","project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "excluded_people" ADD CONSTRAINT "excluded_people_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "excluded_people" ADD CONSTRAINT "excluded_people_excluded_by_members_id_fk" FOREIGN KEY ("excluded_by") REFERENCES "public"."members"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "starred_reads" ADD CONSTRAINT "starred_reads_person_project_fk" FOREIGN KEY ("person_id","project_id") REFERENCES "public"."people"("id","project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stars" ADD CONSTRAINT "stars_person_project_fk" FOREIGN KEY ("person_id","project_id") REFERENCES "public"."people"("id","project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_run_lots" ADD CONSTRAINT "sync_run_lots_run_id_sync_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."sync_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_runs" ADD CONSTRAINT "sync_runs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "api_tokens_hash_key" ON "api_tokens" USING btree ("hash");--> statement-breakpoint
CREATE INDEX "api_tokens_project_id" ON "api_tokens" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "api_tokens_created_by" ON "api_tokens" USING btree ("created_by");--> statement-breakpoint
CREATE UNIQUE INDEX "invitations_token_hash_key" ON "invitations" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "invitations_invited_by" ON "invitations" USING btree ("invited_by");--> statement-breakpoint
CREATE INDEX "invitations_email" ON "invitations" USING btree ("email");--> statement-breakpoint
CREATE INDEX "invitations_expires_at" ON "invitations" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "login_codes_email" ON "login_codes" USING btree ("email");--> statement-breakpoint
CREATE INDEX "login_codes_link" ON "login_codes" USING btree ("secret_hmac") WHERE kind = 'link';--> statement-breakpoint
CREATE INDEX "login_codes_expires_at" ON "login_codes" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "members_single_root" ON "members" USING btree ("is_root") WHERE is_root;--> statement-breakpoint
CREATE UNIQUE INDEX "sessions_token_hash_key" ON "sessions" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "sessions_member_id" ON "sessions" USING btree ("member_id");--> statement-breakpoint
CREATE INDEX "sessions_expires_at" ON "sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "companies_project_domain_key" ON "companies" USING btree ("project_id","domain");--> statement-breakpoint
CREATE UNIQUE INDEX "companies_project_key_key" ON "companies" USING btree ("project_id","key");--> statement-breakpoint
CREATE INDEX "companies_facts" ON "companies" USING gin ("facts" jsonb_path_ops);--> statement-breakpoint
CREATE INDEX "alerts_project_id" ON "alerts" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "alerts_github_app_id" ON "alerts" USING btree ("github_app_id");--> statement-breakpoint
CREATE UNIQUE INDEX "alerts_open_scope_kind_key" ON "alerts" USING btree (coalesce("project_id", 0),coalesce("github_app_id", 0),"kind","key") WHERE resolved_at IS NULL;--> statement-breakpoint
CREATE INDEX "compare_repos_project_id" ON "compare_repos" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "compare_repos_github_repo_id" ON "compare_repos" USING btree ("github_repo_id");--> statement-breakpoint
CREATE UNIQUE INDEX "compare_repos_project_lower_full_name_key" ON "compare_repos" USING btree ("project_id",lower("full_name"));--> statement-breakpoint
CREATE UNIQUE INDEX "compare_repos_project_github_id_key" ON "compare_repos" USING btree ("project_id","github_id") WHERE github_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "compare_repos_project_github_repo_id_key" ON "compare_repos" USING btree ("project_id","github_repo_id") WHERE github_repo_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "github_apps_owner_github_id_key" ON "github_apps" USING btree ("owner_github_id") WHERE owner_github_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "github_apps_exchanging_owner_login_key" ON "github_apps" USING btree (lower("owner_login")) WHERE status = 'exchanging';--> statement-breakpoint
CREATE UNIQUE INDEX "github_apps_app_id_key" ON "github_apps" USING btree ("app_id") WHERE app_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "github_installations_github_app_id" ON "github_installations" USING btree ("github_app_id");--> statement-breakpoint
CREATE INDEX "github_installations_account_github_id" ON "github_installations" USING btree ("account_github_id");--> statement-breakpoint
CREATE UNIQUE INDEX "github_repos_github_id_key" ON "github_repos" USING btree ("github_id");--> statement-breakpoint
CREATE INDEX "github_repos_lower_full_name" ON "github_repos" USING btree (lower("full_name"));--> statement-breakpoint
CREATE INDEX "enrichments_person_id_created_at" ON "enrichments" USING btree ("person_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE UNIQUE INDEX "enrichments_lock_id_key" ON "enrichments" USING btree ("lock_id");--> statement-breakpoint
CREATE INDEX "enrichments_to_review" ON "enrichments" USING btree ("project_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE review_state = 'to_review';--> statement-breakpoint
CREATE INDEX "enrichments_recent" ON "enrichments" USING btree ("project_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE review_state <> 'hidden';--> statement-breakpoint
CREATE INDEX "enrichments_project_config_version" ON "enrichments" USING btree ("project_id","config_version");--> statement-breakpoint
CREATE INDEX "enrichments_reviewed_by" ON "enrichments" USING btree ("reviewed_by");--> statement-breakpoint
CREATE INDEX "enrichments_token_id" ON "enrichments" USING btree ("token_id");--> statement-breakpoint
CREATE UNIQUE INDEX "labels_project_label_key" ON "labels" USING btree ("project_id","label");--> statement-breakpoint
CREATE UNIQUE INDEX "lock_dossiers_lock_id_key" ON "lock_dossiers" USING btree ("lock_id");--> statement-breakpoint
CREATE UNIQUE INDEX "locks_lock_id_key" ON "locks" USING btree ("lock_id");--> statement-breakpoint
CREATE INDEX "locks_token_id" ON "locks" USING btree ("token_id");--> statement-breakpoint
CREATE INDEX "locks_project_config_version" ON "locks" USING btree ("project_id","config_version");--> statement-breakpoint
CREATE INDEX "locks_project_status_expires_at" ON "locks" USING btree ("project_id","status","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "people_project_github_id_key" ON "people" USING btree ("project_id","github_id");--> statement-breakpoint
CREATE INDEX "people_current_enrichment_id" ON "people" USING btree ("current_enrichment_id");--> statement-breakpoint
CREATE INDEX "people_queue" ON "people" USING btree ("project_id","calibration" DESC NULLS FIRST,"queue_rank","queue_at" DESC NULLS FIRST,"id") WHERE enrich_state = 'pending' AND "people"."in_audience" AND NOT "people"."suspect_effective" AND "people"."gone_at" IS NULL;--> statement-breakpoint
CREATE INDEX "people_free_window" ON "people" USING btree ("project_id","first_starred_at" DESC NULLS FIRST,"github_id" DESC NULLS FIRST) INCLUDE ("id") WHERE in_audience AND gone_at IS NULL AND NOT suspect_auto;--> statement-breakpoint
CREATE INDEX "people_counted" ON "people" USING btree ("project_id","first_starred_at" DESC NULLS FIRST,"github_id" DESC NULLS FIRST) INCLUDE ("id") WHERE processed;--> statement-breakpoint
CREATE INDEX "people_orgs_unread" ON "people" USING btree ("project_id","calibration" DESC NULLS FIRST,(enrich_state = 'pending') DESC,"suspect_effective","queue_at" DESC NULLS FIRST,"id") WHERE orgs_read_at IS NULL AND in_audience AND gone_at IS NULL;--> statement-breakpoint
CREATE INDEX "people_orgs_stale" ON "people" USING btree ("project_id","orgs_read_at","id") WHERE orgs_read_at IS NOT NULL AND in_audience AND gone_at IS NULL;--> statement-breakpoint
CREATE INDEX "people_repos_unread" ON "people" USING btree ("project_id","calibration" DESC NULLS FIRST,(enrich_state = 'pending') DESC,"suspect_effective","queue_at" DESC NULLS FIRST,"id") WHERE repos_read_at IS NULL AND in_audience AND gone_at IS NULL;--> statement-breakpoint
CREATE INDEX "people_repos_stale" ON "people" USING btree ("project_id","repos_read_at","id") WHERE repos_read_at IS NOT NULL AND in_audience AND gone_at IS NULL;--> statement-breakpoint
CREATE INDEX "people_calibration" ON "people" USING btree ("project_id","first_starred_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE calibration;--> statement-breakpoint
CREATE INDEX "people_search_tsv" ON "people" USING gin ("search_tsv");--> statement-breakpoint
CREATE INDEX "people_search_trgm" ON "people" USING gin (lower("login" || ' ' || coalesce("name", '')) gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "person_emails_project_email_norm" ON "person_emails" USING btree ("project_id","email_norm");--> statement-breakpoint
CREATE INDEX "person_emails_enrichment_id" ON "person_emails" USING btree ("enrichment_id");--> statement-breakpoint
CREATE INDEX "person_emails_removed_by" ON "person_emails" USING btree ("removed_by");--> statement-breakpoint
CREATE INDEX "person_events_person_id_at" ON "person_events" USING btree ("person_id","at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "person_events_actor" ON "person_events" USING btree ("actor");--> statement-breakpoint
CREATE INDEX "person_fact_values_project_fact_key_value_norm" ON "person_fact_values" USING btree ("project_id","fact_key","value_norm","person_id");--> statement-breakpoint
CREATE INDEX "person_fact_values_company" ON "person_fact_values" USING btree ("project_id","fact_key","person_id") INCLUDE ("employer_key","value_norm","value_display") WHERE scope = 'company';--> statement-breakpoint
CREATE INDEX "person_facts_list" ON "person_facts" USING btree ("project_id","first_starred_at" DESC NULLS FIRST,"person_id" DESC NULLS FIRST) WHERE "person_facts"."in_audience" AND NOT "person_facts"."suspect_effective" AND NOT "person_facts"."gone";--> statement-breakpoint
CREATE INDEX "person_facts_shown" ON "person_facts" USING btree ("project_id","person_id") WHERE shown;--> statement-breakpoint
CREATE INDEX "person_facts_project_employer_key" ON "person_facts" USING btree ("project_id","employer_key");--> statement-breakpoint
CREATE INDEX "person_facts_project_country_code" ON "person_facts" USING btree ("project_id","country_code");--> statement-breakpoint
CREATE INDEX "person_facts_project_last_compare_starred_at" ON "person_facts" USING btree ("project_id","last_compare_starred_at") WHERE last_compare_starred_at IS NOT NULL;--> statement-breakpoint
CREATE INDEX "person_labels_project_label" ON "person_labels" USING btree ("project_id","label");--> statement-breakpoint
CREATE INDEX "person_notes_person_id" ON "person_notes" USING btree ("person_id");--> statement-breakpoint
CREATE INDEX "person_notes_updated_by" ON "person_notes" USING btree ("updated_by");--> statement-breakpoint
CREATE INDEX "person_profile_scores_rank" ON "person_profile_scores" USING btree ("profile_id","effective_level_rank" DESC NULLS FIRST,"scored_at" DESC NULLS LAST,"person_id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "person_profile_scores_profile_id_profile_version" ON "person_profile_scores" USING btree ("profile_id","profile_version");--> statement-breakpoint
CREATE INDEX "person_profile_scores_enrichment_id" ON "person_profile_scores" USING btree ("enrichment_id");--> statement-breakpoint
CREATE INDEX "saved_filters_project_id" ON "saved_filters" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "saved_filters_created_by" ON "saved_filters" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "target_profile_versions_published_by" ON "target_profile_versions" USING btree ("published_by");--> statement-breakpoint
CREATE INDEX "target_profiles_project_id" ON "target_profiles" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "target_profiles_active_name_key" ON "target_profiles" USING btree ("project_id",lower("current_name")) WHERE archived_at IS NULL;--> statement-breakpoint
CREATE INDEX "config_versions_published_by" ON "config_versions" USING btree ("published_by");--> statement-breakpoint
CREATE UNIQUE INDEX "projects_github_repo_id_key" ON "projects" USING btree ("github_repo_id");--> statement-breakpoint
CREATE INDEX "projects_repo_owner_github_id" ON "projects" USING btree ("repo_owner_github_id");--> statement-breakpoint
CREATE UNIQUE INDEX "projects_lower_repo_full_name_key" ON "projects" USING btree (lower("repo_full_name"));--> statement-breakpoint
CREATE UNIQUE INDEX "projects_lower_mcp_server_name_key" ON "projects" USING btree (lower("mcp_server_name"));--> statement-breakpoint
CREATE INDEX "audience_stars_repo_id_project_id_person_id" ON "audience_stars" USING btree ("repo_id","project_id","person_id");--> statement-breakpoint
CREATE INDEX "excluded_people_excluded_by" ON "excluded_people" USING btree ("excluded_by");--> statement-breakpoint
CREATE INDEX "excluded_people_counted" ON "excluded_people" USING btree ("project_id") WHERE counted;--> statement-breakpoint
CREATE INDEX "excluded_people_window" ON "excluded_people" USING btree ("project_id","window_starred_at" DESC NULLS FIRST,"github_id" DESC NULLS FIRST) WHERE window_starred_at IS NOT NULL;--> statement-breakpoint
CREATE INDEX "starred_reads_project_state" ON "starred_reads" USING btree ("project_id","state");--> statement-breakpoint
CREATE UNIQUE INDEX "stars_active_key" ON "stars" USING btree ("person_id") WHERE removed_at IS NULL;--> statement-breakpoint
CREATE INDEX "stars_person_id" ON "stars" USING btree ("person_id");--> statement-breakpoint
CREATE INDEX "stars_project_id_starred_at" ON "stars" USING btree ("project_id","starred_at");--> statement-breakpoint
CREATE INDEX "sync_runs_project_kind_started_at" ON "sync_runs" USING btree ("project_id","kind","started_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE UNIQUE INDEX "sync_runs_one_running" ON "sync_runs" USING btree ("project_id","kind") WHERE status = 'running' AND kind <> 'bulk';
--> statement-breakpoint
ALTER TABLE "audience_stars" SET (
	autovacuum_vacuum_scale_factor = 0.02,
	autovacuum_vacuum_insert_scale_factor = 0.02,
	autovacuum_analyze_scale_factor = 0.01
);
--> statement-breakpoint
ALTER TABLE "enrichments" ALTER COLUMN "payload" SET COMPRESSION lz4;
--> statement-breakpoint
ALTER TABLE "enrichments" ALTER COLUMN "crawl_dossier" SET COMPRESSION lz4;
--> statement-breakpoint
ALTER TABLE "lock_dossiers" ALTER COLUMN "crawl_dossier" SET COMPRESSION lz4;
--> statement-breakpoint
CREATE MATERIALIZED VIEW "audience_repo_counts" AS
SELECT s.project_id, s.repo_id, count(*)::int AS n
FROM audience_stars s
JOIN people p ON p.id = s.person_id AND p.project_id = s.project_id
  AND p.in_audience AND NOT p.suspect_effective AND p.gone_at IS NULL
JOIN github_repos g ON g.id = s.repo_id AND NOT g.is_hidden
GROUP BY s.project_id, s.repo_id
HAVING count(*) >= 3;
--> statement-breakpoint
CREATE UNIQUE INDEX "audience_repo_counts_project_repo_id" ON "audience_repo_counts" USING btree ("project_id","repo_id");
--> statement-breakpoint
CREATE INDEX "audience_repo_counts_project_n" ON "audience_repo_counts" USING btree ("project_id","n" DESC);
--> statement-breakpoint
CREATE INDEX "person_fact_values_text_trgm" ON "person_fact_values" USING gin ("project_id","fact_key","value_norm" gin_trgm_ops) WHERE fact_type = 'text' AND value_norm <> 'unknown';
