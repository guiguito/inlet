CREATE TYPE "public"."inlet_analytics_incident_kind" AS ENUM('storage_cap_reached', 'storage_cap_exceeded', 'rate_limited', 'event_name_limit', 'event_name_rate', 'invalid_events');--> statement-breakpoint
CREATE TYPE "public"."inlet_color_scheme" AS ENUM('light', 'dark', 'system');--> statement-breakpoint
CREATE TYPE "public"."inlet_config_activity_kind" AS ENUM('publish', 'rollback', 'unpublish');--> statement-breakpoint
CREATE TYPE "public"."inlet_config_reach_kind" AS ENUM('fetch', 'not_modified', 'version', 'refused', 'condition', 'variant');--> statement-breakpoint
CREATE TYPE "public"."inlet_crash_group_state" AS ENUM('open', 'resolved', 'ignored');--> statement-breakpoint
CREATE TYPE "public"."inlet_credential_type" AS ENUM('publishable', 'secret');--> statement-breakpoint
CREATE TYPE "public"."inlet_delivery_kind" AS ENUM('submission_received', 'crash_group_opened', 'crash_group_regressed', 'analytics_data_health', 'config_published', 'config_rolled_back', 'config_unpublished', 'email_connection_problem', 'email_domain_problem', 'email_transactional_guard', 'email_key_ceiling', 'email_webhook_disabled');--> statement-breakpoint
CREATE TYPE "public"."inlet_embedding" AS ENUM('anywhere', 'listed', 'nowhere');--> statement-breakpoint
CREATE TYPE "public"."inlet_erasure_kind" AS ENUM('installation', 'user', 'address');--> statement-breakpoint
CREATE TYPE "public"."inlet_intent_status" AS ENUM('active', 'finalized');--> statement-breakpoint
CREATE TYPE "public"."inlet_purge_status" AS ENUM('pending', 'failed');--> statement-breakpoint
CREATE TYPE "public"."inlet_slack_content" AS ENUM('link_only', 'answers', 'answers_with_email');--> statement-breakpoint
CREATE TYPE "public"."inlet_corner_radius" AS ENUM('sharp', 'soft', 'round');--> statement-breakpoint
CREATE TYPE "public"."inlet_delivery_status" AS ENUM('pending', 'sent', 'failed');--> statement-breakpoint
CREATE TYPE "public"."inlet_role" AS ENUM('admin', 'creator', 'viewer');--> statement-breakpoint
CREATE TYPE "public"."inlet_scan_status" AS ENUM('skipped', 'clean', 'error');--> statement-breakpoint
CREATE TYPE "public"."inlet_typeface" AS ENUM('sans', 'serif', 'mono');--> statement-breakpoint
CREATE TYPE "public"."inlet_email_batch_outcome" AS ENUM('answered', 'retry', 'paused', 'split', 'unknown');--> statement-breakpoint
CREATE TYPE "public"."inlet_email_bounce_class" AS ENUM('hard', 'soft', 'undetermined');--> statement-breakpoint
CREATE TYPE "public"."inlet_email_connection_state" AS ENUM('ready', 'limited', 'paused', 'failing');--> statement-breakpoint
CREATE TYPE "public"."inlet_email_consent_state" AS ENUM('pending', 'subscribed', 'unsubscribed', 'removed', 'granted', 'refused');--> statement-breakpoint
CREATE TYPE "public"."inlet_email_domain_state" AS ENUM('pending', 'verified', 'partial', 'failed');--> statement-breakpoint
CREATE TYPE "public"."inlet_email_event_type" AS ENUM('accepted', 'delayed', 'delivered', 'bounced', 'complained', 'suppressed', 'failed', 'informational', 'opened', 'clicked', 'unsubscribed');--> statement-breakpoint
CREATE TYPE "public"."inlet_email_header_alignment" AS ENUM('start', 'center');--> statement-breakpoint
CREATE TYPE "public"."inlet_email_import_kind" AS ENUM('contacts', 'suppressions');--> statement-breakpoint
CREATE TYPE "public"."inlet_email_import_state" AS ENUM('uploaded', 'running', 'finished', 'failed');--> statement-breakpoint
CREATE TYPE "public"."inlet_email_message_state" AS ENUM('pending', 'queued', 'sending', 'accepted', 'delivered', 'bounced', 'failed', 'unknown', 'canceled', 'skipped');--> statement-breakpoint
CREATE TYPE "public"."inlet_email_sending_kind" AS ENUM('transactional', 'confirmation', 'welcome', 'issue', 'campaign', 'flow', 'test', 'diagnostic');--> statement-breakpoint
CREATE TYPE "public"."inlet_email_source" AS ENUM('user', 'key', 'import', 'bulk', 'public_page', 'mail_client', 'complaint', 'bounce', 'provider');--> statement-breakpoint
CREATE TYPE "public"."inlet_email_stream" AS ENUM('transactional', 'service', 'marketing');--> statement-breakpoint
CREATE TYPE "public"."inlet_email_subscription_state" AS ENUM('pending', 'subscribed', 'unsubscribed');--> statement-breakpoint
CREATE TYPE "public"."inlet_email_suppression_reason" AS ENUM('hard_bounce', 'complaint', 'manual', 'unsubscribed_all');--> statement-breakpoint
CREATE TYPE "public"."inlet_email_template_purpose" AS ENUM('campaign', 'newsletter', 'flow', 'transactional');--> statement-breakpoint
CREATE TYPE "public"."inlet_email_tracking_choice" AS ENUM('unknown', 'granted', 'refused');--> statement-breakpoint
CREATE TYPE "public"."inlet_email_tracking_mode" AS ENUM('off', 'total', 'individual');--> statement-breakpoint
CREATE TYPE "public"."inlet_email_warmup_state" AS ENUM('running', 'paused', 'ended');--> statement-breakpoint
CREATE TABLE "analytics_cohorts" (
	"id" text PRIMARY KEY NOT NULL,
	"analytics_database_id" text NOT NULL,
	"name" text NOT NULL,
	"definition" jsonb NOT NULL,
	"standard" boolean DEFAULT false NOT NULL,
	"created_by" text,
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analytics_database_memberships" (
	"analytics_database_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" "inlet_role" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "analytics_database_memberships_analytics_database_id_user_id_pk" PRIMARY KEY("analytics_database_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "analytics_database_removals" (
	"database_key" integer PRIMARY KEY NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analytics_databases" (
	"id" text PRIMARY KEY NOT NULL,
	"key" integer GENERATED ALWAYS AS IDENTITY (sequence name "analytics_databases_key_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"timezone" text NOT NULL,
	"max_age_days" integer NOT NULL,
	"max_events" bigint NOT NULL,
	"lateness_days" integer NOT NULL,
	"country_derivation" boolean DEFAULT true NOT NULL,
	"kept_from" date,
	"installation_secret" text NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analytics_dropped_counts" (
	"database_key" integer NOT NULL,
	"hour" timestamp with time zone NOT NULL,
	"rate_limit_exceeded" bigint DEFAULT 0 NOT NULL,
	"installation_rate_limited" bigint DEFAULT 0 NOT NULL,
	"event_too_old" bigint DEFAULT 0 NOT NULL,
	"event_too_large" bigint DEFAULT 0 NOT NULL,
	"event_name_limit" bigint DEFAULT 0 NOT NULL,
	"event_name_rate" bigint DEFAULT 0 NOT NULL,
	"event_blocked" bigint DEFAULT 0 NOT NULL,
	"invalid_event" bigint DEFAULT 0 NOT NULL,
	"unknown_field" bigint DEFAULT 0 NOT NULL,
	"missing_identity" bigint DEFAULT 0 NOT NULL,
	"removed_by_cap" bigint DEFAULT 0 NOT NULL,
	"truncated" bigint DEFAULT 0 NOT NULL,
	"param_keys_dropped" bigint DEFAULT 0 NOT NULL,
	"categories_dropped" bigint DEFAULT 0 NOT NULL,
	"placeholders_dropped" bigint DEFAULT 0 NOT NULL,
	"clock_corrected" bigint DEFAULT 0 NOT NULL,
	"duplicates" bigint DEFAULT 0 NOT NULL,
	"accepted" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "analytics_dropped_counts_database_key_hour_pk" PRIMARY KEY("database_key","hour")
);
--> statement-breakpoint
CREATE TABLE "analytics_event_categories" (
	"database_key" integer NOT NULL,
	"event_name_id" bigint NOT NULL,
	"category" text NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "analytics_event_categories_database_key_event_name_id_category_pk" PRIMARY KEY("database_key","event_name_id","category")
);
--> statement-breakpoint
CREATE TABLE "analytics_event_name_deletions" (
	"event_name_id" bigint PRIMARY KEY NOT NULL,
	"database_key" integer NOT NULL,
	"name" text NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"submitted_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"completed_at" timestamp with time zone,
	"files_cleared_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "analytics_event_names" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "analytics_event_names_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 4294967295 START WITH 1 CACHE 1),
	"database_key" integer NOT NULL,
	"name" text NOT NULL,
	"category" text,
	"description" text,
	"hidden" boolean DEFAULT false NOT NULL,
	"blocked" boolean DEFAULT false NOT NULL,
	"standard" boolean DEFAULT false NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone,
	"events_24h" bigint DEFAULT 0 NOT NULL,
	"installations_24h" bigint DEFAULT 0 NOT NULL,
	"users_24h" bigint DEFAULT 0 NOT NULL,
	"computed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "analytics_event_params" (
	"database_key" integer NOT NULL,
	"event_name_id" bigint NOT NULL,
	"key" text NOT NULL,
	"observed_types" text[] DEFAULT '{}'::text[] NOT NULL,
	"description" text,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "analytics_event_params_database_key_event_name_id_key_pk" PRIMARY KEY("database_key","event_name_id","key")
);
--> statement-breakpoint
CREATE TABLE "analytics_funnels" (
	"id" text PRIMARY KEY NOT NULL,
	"analytics_database_id" text NOT NULL,
	"name" text NOT NULL,
	"definition" jsonb NOT NULL,
	"created_by" text,
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analytics_incidents" (
	"id" integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "analytics_incidents_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"analytics_database_id" text NOT NULL,
	"kind" "inlet_analytics_incident_kind" NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"figures" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analytics_pending_erasures" (
	"id" integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "analytics_pending_erasures_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"database_key" integer NOT NULL,
	"kind" "inlet_erasure_kind" NOT NULL,
	"erased_id" text NOT NULL,
	"installation_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved" boolean DEFAULT true NOT NULL,
	"states_submitted_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"erasure_id" integer,
	"crash_database_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"feedback_database_ids" text[] DEFAULT '{}'::text[] NOT NULL
);
--> statement-breakpoint
CREATE TABLE "attachments" (
	"id" text PRIMARY KEY NOT NULL,
	"submission_intent_id" text NOT NULL,
	"question_id" text NOT NULL,
	"submission_id" text,
	"feedback_database_id" text NOT NULL,
	"storage_key" text NOT NULL,
	"original_filename" text,
	"original_media_type" text NOT NULL,
	"stored_media_type" text NOT NULL,
	"original_bytes" bigint NOT NULL,
	"stored_bytes" bigint NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"bound" boolean DEFAULT false NOT NULL,
	"scan_status" "inlet_scan_status" DEFAULT 'skipped' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "config_activity" (
	"id" integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "config_activity_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"config_database_id" text NOT NULL,
	"kind" "inlet_config_activity_kind" NOT NULL,
	"actor_user_id" text,
	"actor_credential_id" text,
	"version_number" integer,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "config_activity_one_actor" CHECK (num_nonnulls("config_activity"."actor_user_id", "config_activity"."actor_credential_id") = 1)
);
--> statement-breakpoint
CREATE TABLE "config_database_memberships" (
	"config_database_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" "inlet_role" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "config_database_memberships_config_database_id_user_id_pk" PRIMARY KEY("config_database_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "config_databases" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"refresh_interval_minutes" integer NOT NULL,
	"country_derivation" boolean DEFAULT true NOT NULL,
	"active_version_number" integer,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "config_drafts" (
	"config_database_id" text PRIMARY KEY NOT NULL,
	"template" jsonb NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"updated_by_user_id" text,
	"updated_by_credential_id" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "config_drafts_one_actor" CHECK (num_nonnulls("config_drafts"."updated_by_user_id", "config_drafts"."updated_by_credential_id") = 1)
);
--> statement-breakpoint
CREATE TABLE "config_reach" (
	"config_database_id" text NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"kind" "inlet_config_reach_kind" NOT NULL,
	"subject" text DEFAULT '' NOT NULL,
	"count" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "config_reach_config_database_id_period_start_kind_subject_pk" PRIMARY KEY("config_database_id","period_start","kind","subject")
);
--> statement-breakpoint
CREATE TABLE "config_versions" (
	"config_database_id" text NOT NULL,
	"number" integer NOT NULL,
	"template" jsonb NOT NULL,
	"published_by_user_id" text,
	"published_by_credential_id" text,
	"published_at" timestamp with time zone DEFAULT now() NOT NULL,
	"note" text,
	"draft_revision" integer NOT NULL,
	"change_summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"rolled_back_from" integer,
	CONSTRAINT "config_versions_config_database_id_number_pk" PRIMARY KEY("config_database_id","number"),
	CONSTRAINT "config_versions_one_actor" CHECK (num_nonnulls("config_versions"."published_by_user_id", "config_versions"."published_by_credential_id") = 1)
);
--> statement-breakpoint
CREATE TABLE "crash_database_memberships" (
	"crash_database_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" "inlet_role" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "crash_database_memberships_crash_database_id_user_id_pk" PRIMARY KEY("crash_database_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "crash_databases" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"grouping_version" integer NOT NULL,
	"retention_cap" integer NOT NULL,
	"retention_max_age_days" integer,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "crash_dropped_counts" (
	"crash_database_id" text NOT NULL,
	"hour" timestamp with time zone NOT NULL,
	"rate_limited" integer DEFAULT 0 NOT NULL,
	"evicted" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "crash_dropped_counts_crash_database_id_hour_pk" PRIMARY KEY("crash_database_id","hour")
);
--> statement-breakpoint
CREATE TABLE "crash_group_daily" (
	"crash_group_id" text NOT NULL,
	"crash_database_id" text NOT NULL,
	"day" text NOT NULL,
	"release_id" text NOT NULL,
	"os_name" text DEFAULT '' NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "crash_group_daily_crash_group_id_day_release_id_os_name_pk" PRIMARY KEY("crash_group_id","day","release_id","os_name")
);
--> statement-breakpoint
CREATE TABLE "crash_group_users" (
	"crash_group_id" text NOT NULL,
	"user_id" text NOT NULL,
	CONSTRAINT "crash_group_users_crash_group_id_user_id_pk" PRIMARY KEY("crash_group_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "crash_groups" (
	"id" text PRIMARY KEY NOT NULL,
	"crash_database_id" text NOT NULL,
	"fingerprint" text NOT NULL,
	"kind" text NOT NULL,
	"exception_type" text,
	"top_frame" text,
	"module" text,
	"sample_message" text,
	"state" "inlet_crash_group_state" DEFAULT 'open' NOT NULL,
	"regressed" boolean DEFAULT false NOT NULL,
	"resolved_in_release_id" text,
	"state_changed_by" text,
	"state_changed_at" timestamp with time zone,
	"count" integer DEFAULT 0 NOT NULL,
	"affected_users" integer DEFAULT 0 NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"first_release_id" text,
	"last_release_id" text,
	"latest_report_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "crash_releases" (
	"id" text PRIMARY KEY NOT NULL,
	"crash_database_id" text NOT NULL,
	"version" text NOT NULL,
	"build" text DEFAULT '' NOT NULL,
	"channel" text DEFAULT '' NOT NULL,
	"order" integer NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "crash_reports" (
	"id" text PRIMARY KEY NOT NULL,
	"crash_database_id" text NOT NULL,
	"crash_group_id" text NOT NULL,
	"event_id" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"effective_at" timestamp with time zone NOT NULL,
	"clock_skew" boolean DEFAULT false NOT NULL,
	"kind" text NOT NULL,
	"release_id" text NOT NULL,
	"os_name" text,
	"os_version" text,
	"arch" text,
	"user_id" text,
	"installation_id" uuid,
	"session_id" uuid,
	"credential_id" text,
	"envelope" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "erasures" (
	"id" integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "erasures_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"project_id" text NOT NULL,
	"actor_user_id" text,
	"actor_credential_id" text,
	"kind" "inlet_erasure_kind" NOT NULL,
	"counts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "feedback_database_memberships" (
	"feedback_database_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" "inlet_role" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "feedback_database_memberships_feedback_database_id_user_id_pk" PRIMARY KEY("feedback_database_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "feedback_databases" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"active_version_id" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "form_drafts" (
	"feedback_database_id" text PRIMARY KEY NOT NULL,
	"definition" jsonb NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "form_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"feedback_database_id" text NOT NULL,
	"version" integer NOT NULL,
	"definition" jsonb NOT NULL,
	"source_revision" integer NOT NULL,
	"published_by" text,
	"published_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hosted_forms" (
	"feedback_database_id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"logo_storage_key" text,
	"logo_media_type" text,
	"logo_width" integer,
	"logo_height" integer,
	"logo_bytes" bigint,
	"logo_alt" text,
	"accent_color" text DEFAULT '#18181B' NOT NULL,
	"color_scheme" "inlet_color_scheme" DEFAULT 'system' NOT NULL,
	"corner_radius" "inlet_corner_radius" DEFAULT 'soft' NOT NULL,
	"typeface" "inlet_typeface" DEFAULT 'sans' NOT NULL,
	"submit_label" text DEFAULT 'Submit' NOT NULL,
	"thank_you_title" text DEFAULT 'Thank you' NOT NULL,
	"thank_you_body" text DEFAULT 'Your feedback has been recorded.' NOT NULL,
	"closed_message" text DEFAULT 'This form is not accepting responses right now.' NOT NULL,
	"redirect_url" text,
	"show_progress" boolean DEFAULT true NOT NULL,
	"embedding" "inlet_embedding" DEFAULT 'anywhere' NOT NULL,
	"allowed_origins" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "invitations" (
	"id" text PRIMARY KEY NOT NULL,
	"token_hash" text NOT NULL,
	"project_id" text,
	"feedback_database_id" text,
	"crash_database_id" text,
	"analytics_database_id" text,
	"config_database_id" text,
	"email_database_id" text,
	"role" "inlet_role" NOT NULL,
	"created_by" text,
	"created_by_credential_id" text,
	"expires_at" timestamp with time zone NOT NULL,
	"redeemed_by" text,
	"redeemed_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notification_deliveries" (
	"id" integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "notification_deliveries_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"kind" "inlet_delivery_kind" DEFAULT 'submission_received' NOT NULL,
	"submission_id" text,
	"crash_group_id" text,
	"analytics_incident_id" integer,
	"email_incident_id" text,
	"resolution" boolean DEFAULT false NOT NULL,
	"config_activity_id" integer,
	"feedback_database_id" text NOT NULL,
	"status" "inlet_delivery_status" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_credentials" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"type" "inlet_credential_type" NOT NULL,
	"label" text NOT NULL,
	"secret_hash" text,
	"publishable_key" text,
	"prefix" text NOT NULL,
	"last_four" text NOT NULL,
	"last_used_at" timestamp with time zone,
	"rotated_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_memberships" (
	"project_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" "inlet_role" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_memberships_project_id_user_id_pk" PRIMARY KEY("project_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "slack_notifications" (
	"feedback_database_id" text PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"webhook_url" text,
	"content_level" "inlet_slack_content" DEFAULT 'answers' NOT NULL,
	"message_title" text,
	"channel" text,
	"username" text,
	"icon_emoji" text,
	"muted_kinds" text[] DEFAULT '{}'::text[] NOT NULL,
	"last_delivery_at" timestamp with time zone,
	"last_error_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "storage_purge_queue" (
	"id" integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "storage_purge_queue_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"storage_key" text NOT NULL,
	"status" "inlet_purge_status" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "submission_intents" (
	"id" text PRIMARY KEY NOT NULL,
	"feedback_database_id" text NOT NULL,
	"form_version_id" text NOT NULL,
	"token_hash" text NOT NULL,
	"status" "inlet_intent_status" DEFAULT 'active' NOT NULL,
	"payload_hash" text,
	"submission_id" text,
	"submission_deleted_at" timestamp with time zone,
	"upload_count" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"finalized_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "submission_views" (
	"user_id" text NOT NULL,
	"feedback_database_id" text NOT NULL,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "submission_views_user_id_feedback_database_id_pk" PRIMARY KEY("user_id","feedback_database_id")
);
--> statement-breakpoint
CREATE TABLE "submissions" (
	"id" text PRIMARY KEY NOT NULL,
	"feedback_database_id" text NOT NULL,
	"form_version_id" text NOT NULL,
	"form_version" integer NOT NULL,
	"submission_intent_id" text NOT NULL,
	"answers" jsonb NOT NULL,
	"client_context" jsonb,
	"observed_ip" text,
	"installation_id" uuid,
	"session_id" uuid,
	"user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" text PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"password_hash" text NOT NULL,
	"display_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_activity" (
	"id" integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "email_activity_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"email_database_id" text NOT NULL,
	"kind" text NOT NULL,
	"actor_user_id" text,
	"actor_credential_id" text,
	"subject_id" text,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_activity_one_actor" CHECK (num_nonnulls("email_activity"."actor_user_id", "email_activity"."actor_credential_id") <= 1)
);
--> statement-breakpoint
CREATE TABLE "email_attachments" (
	"id" text PRIMARY KEY NOT NULL,
	"email_database_id" text NOT NULL,
	"message_id" text NOT NULL,
	"position" smallint NOT NULL,
	"filename" text NOT NULL,
	"content_type" text NOT NULL,
	"bytes" integer NOT NULL,
	"storage_key" text NOT NULL,
	"scan_status" "inlet_scan_status" DEFAULT 'skipped' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_attribute_keys" (
	"email_database_id" text NOT NULL,
	"key" text NOT NULL,
	"observed_types" text[] DEFAULT '{}'::text[] NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_attribute_keys_email_database_id_key_pk" PRIMARY KEY("email_database_id","key")
);
--> statement-breakpoint
CREATE TABLE "email_brands" (
	"id" text PRIMARY KEY NOT NULL,
	"email_database_id" text NOT NULL,
	"name" text NOT NULL,
	"logo_media_id" text,
	"icon_media_id" text,
	"light" jsonb NOT NULL,
	"dark" jsonb NOT NULL,
	"typeface" "inlet_typeface" DEFAULT 'sans' NOT NULL,
	"header_alignment" "inlet_email_header_alignment" DEFAULT 'start' NOT NULL,
	"corner_radius" "inlet_corner_radius" DEFAULT 'soft' NOT NULL,
	"links" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"footer_text" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"sent_with_inlet" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_confirmations" (
	"id" integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "email_confirmations_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"contact_id" text NOT NULL,
	"list_id" text NOT NULL,
	"secret_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"message_id" text,
	"source" "inlet_email_source" NOT NULL,
	"placement" text,
	"wording_version" text,
	"wording" text,
	"language" text,
	"page_address" text,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_confirmations_sent" (
	"email_database_id" text NOT NULL,
	"address_hash" text NOT NULL,
	"sent_at" timestamp with time zone NOT NULL,
	CONSTRAINT "email_confirmations_sent_email_database_id_address_hash_sent_at_pk" PRIMARY KEY("email_database_id","address_hash","sent_at")
);
--> statement-breakpoint
CREATE TABLE "email_connections" (
	"id" text PRIMARY KEY NOT NULL,
	"email_database_id" text NOT NULL,
	"name" text NOT NULL,
	"provider" text NOT NULL,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"provider_resources" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"credential_encrypted" text,
	"credential_hint" text,
	"signing_secret_encrypted" text,
	"signing_secret_hint" text,
	"capabilities" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"state" "inlet_email_connection_state" DEFAULT 'failing' NOT NULL,
	"state_reasons" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"paused_by" text,
	"paused_until" timestamp with time zone,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"last_check_at" timestamp with time zone,
	"next_check_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_event_at" timestamp with time zone,
	"events_refused" integer DEFAULT 0 NOT NULL,
	"events_unmatched" integer DEFAULT 0 NOT NULL,
	"suppressions_read_at" timestamp with time zone,
	"suppressions_next_at" timestamp with time zone,
	"suppressions_problem" text,
	"usage_day" date,
	"usage_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_consent_records" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "email_consent_records_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"contact_id" text NOT NULL,
	"list_id" text,
	"via_list_id" text,
	"state" "inlet_email_consent_state" NOT NULL,
	"source" "inlet_email_source" NOT NULL,
	"placement" text,
	"wording_version" text,
	"wording" text,
	"language" text,
	"page_address" text,
	"requested_at" timestamp with time zone,
	"reason" text,
	"message_id" text,
	"import_id" text,
	"actor_user_id" text,
	"actor_credential_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_consent_records_one_actor" CHECK (num_nonnulls("email_consent_records"."actor_user_id", "email_consent_records"."actor_credential_id") <= 1)
);
--> statement-breakpoint
CREATE TABLE "email_contact_tags" (
	"contact_id" text NOT NULL,
	"tag_normalized" text NOT NULL,
	"tag" text NOT NULL,
	"email_database_id" text NOT NULL,
	CONSTRAINT "email_contact_tags_contact_id_tag_normalized_pk" PRIMARY KEY("contact_id","tag_normalized")
);
--> statement-breakpoint
CREATE TABLE "email_contacts" (
	"id" text PRIMARY KEY NOT NULL,
	"email_database_id" text NOT NULL,
	"address" text NOT NULL,
	"address_normalized" text NOT NULL,
	"address_hash" text NOT NULL,
	"former_address_hashes" text[] DEFAULT '{}'::text[] NOT NULL,
	"user_id" text,
	"first_name" text,
	"last_name" text,
	"company" text,
	"language" text,
	"timezone" text,
	"attributes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"tracking_choice" "inlet_email_tracking_choice" DEFAULT 'unknown' NOT NULL,
	"marketing_paused_until" timestamp with time zone,
	"source" "inlet_email_source" NOT NULL,
	"last_message_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_content_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"email_database_id" text NOT NULL,
	"sending_kind" "inlet_email_sending_kind" NOT NULL,
	"sending_id" text,
	"hash" text NOT NULL,
	"renderer_version" integer NOT NULL,
	"default_language" text NOT NULL,
	"compiled" jsonb NOT NULL,
	"values_read" text[] DEFAULT '{}'::text[] NOT NULL,
	"sender" jsonb NOT NULL,
	"track_clicks" "inlet_email_tracking_mode" DEFAULT 'off' NOT NULL,
	"track_opens" "inlet_email_tracking_mode" DEFAULT 'off' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_counters" (
	"email_database_id" text NOT NULL,
	"sending_id" text DEFAULT '' NOT NULL,
	"dimension" text NOT NULL,
	"value" text DEFAULT '' NOT NULL,
	"day" date NOT NULL,
	"step" text DEFAULT '' NOT NULL,
	"wave" integer DEFAULT 0 NOT NULL,
	"variant" text DEFAULT '' NOT NULL,
	"stream" "inlet_email_stream" NOT NULL,
	"sending_kind" "inlet_email_sending_kind" NOT NULL,
	"on_test_connection" boolean DEFAULT false NOT NULL,
	"recipients" integer DEFAULT 0 NOT NULL,
	"attempted" integer DEFAULT 0 NOT NULL,
	"accepted" integer DEFAULT 0 NOT NULL,
	"delivered" integer DEFAULT 0 NOT NULL,
	"bounced_hard" integer DEFAULT 0 NOT NULL,
	"bounced_soft" integer DEFAULT 0 NOT NULL,
	"bounced_suppressed" integer DEFAULT 0 NOT NULL,
	"complained" integer DEFAULT 0 NOT NULL,
	"failed" integer DEFAULT 0 NOT NULL,
	"unknown" integer DEFAULT 0 NOT NULL,
	"canceled" integer DEFAULT 0 NOT NULL,
	"skipped_suppressed" integer DEFAULT 0 NOT NULL,
	"skipped_not_subscribed" integer DEFAULT 0 NOT NULL,
	"skipped_marketing_paused" integer DEFAULT 0 NOT NULL,
	"skipped_frequency_cap" integer DEFAULT 0 NOT NULL,
	"skipped_held_out" integer DEFAULT 0 NOT NULL,
	"skipped_contact_deleted" integer DEFAULT 0 NOT NULL,
	"unsubscribed" integer DEFAULT 0 NOT NULL,
	"unsubscribed_too_many" integer DEFAULT 0 NOT NULL,
	"unsubscribed_not_relevant" integer DEFAULT 0 NOT NULL,
	"unsubscribed_never_signed_up" integer DEFAULT 0 NOT NULL,
	"unsubscribed_other" integer DEFAULT 0 NOT NULL,
	"clicks" integer DEFAULT 0 NOT NULL,
	"machine_clicks" integer DEFAULT 0 NOT NULL,
	"opens" integer DEFAULT 0 NOT NULL,
	"machine_opens" integer DEFAULT 0 NOT NULL,
	"tracked_delivered" integer DEFAULT 0 NOT NULL,
	"tracked_clicked" integer DEFAULT 0 NOT NULL,
	"tracked_opened" integer DEFAULT 0 NOT NULL,
	"goal_reached" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "email_counters_pk" PRIMARY KEY("email_database_id","sending_id","dimension","value","day","step","wave","variant","stream","sending_kind","on_test_connection")
);
--> statement-breakpoint
CREATE TABLE "email_database_memberships" (
	"email_database_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" "inlet_role" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_database_memberships_email_database_id_user_id_pk" PRIMARY KEY("email_database_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "email_database_removals" (
	"email_database_id" text PRIMARY KEY NOT NULL,
	"email_database_key" integer NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_databases" (
	"id" text PRIMARY KEY NOT NULL,
	"key" integer GENERATED ALWAYS AS IDENTITY (sequence name "email_databases_key_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"timezone" text NOT NULL,
	"previous_timezones" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"default_language" text NOT NULL,
	"signing_secret" text NOT NULL,
	"track_clicks" "inlet_email_tracking_mode" DEFAULT 'total' NOT NULL,
	"track_opens" "inlet_email_tracking_mode" DEFAULT 'off' NOT NULL,
	"message_retention_months" integer NOT NULL,
	"content_retention_days" integer NOT NULL,
	"event_retention_days" integer NOT NULL,
	"key_sending" boolean DEFAULT false NOT NULL,
	"key_addresses_per_day" integer,
	"key_critical_addresses_per_day" integer,
	"automatic_per_hour" integer,
	"automatic_per_day" integer,
	"guard_bounce_percent" double precision DEFAULT 2 NOT NULL,
	"guard_complaint_percent" double precision DEFAULT 0.1 NOT NULL,
	"link_domain" text,
	"link_domain_verified_at" timestamp with time zone,
	"link_domain_checked_at" timestamp with time zone,
	"link_domain_next_check_at" timestamp with time zone,
	"link_domain_problem" text,
	"released_hold_label" text,
	"hold_label" text,
	"hold_since" timestamp with time zone,
	"hold_last_activity_at" timestamp with time zone,
	"hold_labels_in" bigint,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_domains" (
	"id" text PRIMARY KEY NOT NULL,
	"email_database_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"name" text NOT NULL,
	"provider_id" text,
	"state" "inlet_email_domain_state" DEFAULT 'pending' NOT NULL,
	"reason" text,
	"records" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"dns_findings" jsonb,
	"paused_at" timestamp with time zone,
	"paused_until" timestamp with time zone,
	"pause_reason" text,
	"bulk_paused_at" timestamp with time zone,
	"bulk_pause_reason" text,
	"verified_at" timestamp with time zone,
	"last_check_at" timestamp with time zone,
	"next_check_at" timestamp with time zone DEFAULT now() NOT NULL,
	"check_interval" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_idempotency_keys" (
	"email_database_id" text NOT NULL,
	"key" text NOT NULL,
	"request_hash" text NOT NULL,
	"message_id" text NOT NULL,
	"answer" jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "email_idempotency_keys_email_database_id_key_pk" PRIMARY KEY("email_database_id","key")
);
--> statement-breakpoint
CREATE TABLE "email_import_problems" (
	"import_id" text NOT NULL,
	"line" integer NOT NULL,
	"position" smallint NOT NULL,
	"refused" boolean NOT NULL,
	"column_name" text DEFAULT '' NOT NULL,
	"code" text NOT NULL,
	"message" text NOT NULL,
	CONSTRAINT "email_import_problems_import_id_line_position_pk" PRIMARY KEY("import_id","line","position")
);
--> statement-breakpoint
CREATE TABLE "email_imports" (
	"id" text PRIMARY KEY NOT NULL,
	"email_database_id" text NOT NULL,
	"kind" "inlet_email_import_kind" NOT NULL,
	"state" "inlet_email_import_state" DEFAULT 'uploaded' NOT NULL,
	"file_key" text,
	"filename" text,
	"bytes" bigint NOT NULL,
	"separator" text DEFAULT ',' NOT NULL,
	"mapping" jsonb,
	"list_id" text,
	"stated_consent" text,
	"records" integer DEFAULT 0 NOT NULL,
	"counts" jsonb DEFAULT '{"created":0,"updated":0,"unchanged":0,"refused":0,"leftAlone":0}'::jsonb NOT NULL,
	"processed_lines" integer DEFAULT 0 NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"error" text,
	"actor_user_id" text,
	"actor_credential_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"files_deleted_at" timestamp with time zone,
	CONSTRAINT "email_imports_one_actor" CHECK (num_nonnulls("email_imports"."actor_user_id", "email_imports"."actor_credential_id") = 1)
);
--> statement-breakpoint
CREATE TABLE "email_incidents" (
	"id" text PRIMARY KEY NOT NULL,
	"email_database_id" text NOT NULL,
	"kind" text NOT NULL,
	"subject" text DEFAULT '' NOT NULL,
	"figures" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "email_key_reach" (
	"email_database_id" text NOT NULL,
	"day" date NOT NULL,
	"purpose" text NOT NULL,
	"credential_id" text NOT NULL,
	"address_hash" text NOT NULL,
	"reached_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_key_reach_email_database_id_day_purpose_credential_id_address_hash_pk" PRIMARY KEY("email_database_id","day","purpose","credential_id","address_hash")
);
--> statement-breakpoint
CREATE TABLE "email_links" (
	"id" text PRIMARY KEY NOT NULL,
	"content_version_id" text NOT NULL,
	"language" text NOT NULL,
	"variant" text DEFAULT '' NOT NULL,
	"position" integer NOT NULL,
	"url" text NOT NULL,
	"tracked" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_list_daily" (
	"list_id" text NOT NULL,
	"day" date NOT NULL,
	"subscribed" integer DEFAULT 0 NOT NULL,
	"unsubscribed" integer DEFAULT 0 NOT NULL,
	"removed" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "email_list_daily_list_id_day_pk" PRIMARY KEY("list_id","day")
);
--> statement-breakpoint
CREATE TABLE "email_lists" (
	"id" text PRIMARY KEY NOT NULL,
	"email_database_id" text NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"translations" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"sender_id" text,
	"public" boolean DEFAULT false NOT NULL,
	"double_opt_in" boolean DEFAULT true NOT NULL,
	"also_subscribe_to" text[] DEFAULT '{}'::text[] NOT NULL,
	"confirmation_draft" jsonb,
	"confirmation_revision" integer DEFAULT 0 NOT NULL,
	"confirmation_version_id" text,
	"confirmation_published_revision" integer DEFAULT 0 NOT NULL,
	"confirmation_published_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_media" (
	"id" text PRIMARY KEY NOT NULL,
	"email_database_id" text NOT NULL,
	"public_key" text NOT NULL,
	"storage_key" text NOT NULL,
	"filename" text NOT NULL,
	"media_type" text NOT NULL,
	"bytes" bigint NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"alternative_text" text DEFAULT '' NOT NULL,
	"scan_status" "inlet_scan_status" DEFAULT 'skipped' NOT NULL,
	"actor_user_id" text,
	"actor_credential_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_message_events" (
	"email_database_id" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"message_id" text,
	"content_version_id" text,
	"link_id" text,
	"language" text,
	"variant" text,
	"type" "inlet_email_event_type" NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"bounce_class" "inlet_email_bounce_class",
	"machine" boolean DEFAULT false NOT NULL,
	"on_test_connection" boolean DEFAULT false NOT NULL,
	"count" integer DEFAULT 1 NOT NULL,
	"diagnostic" text,
	"provider_event_id" text,
	"copied_to_event_store" boolean DEFAULT false NOT NULL,
	"copied_to_analytics" boolean,
	CONSTRAINT "email_message_events_email_database_id_recorded_at_id_pk" PRIMARY KEY("email_database_id","recorded_at","id")
) PARTITION BY RANGE ("recorded_at");
--> statement-breakpoint
CREATE TABLE "email_message_events_default" PARTITION OF "email_message_events" DEFAULT;
--> statement-breakpoint
CREATE TABLE "email_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"email_database_id" text NOT NULL,
	"contact_id" text,
	"address" text,
	"address_normalized" text,
	"address_removed" boolean DEFAULT false NOT NULL,
	"recipient_name" text,
	"recipient_domain" text NOT NULL,
	"sending_kind" "inlet_email_sending_kind" NOT NULL,
	"sending_id" text,
	"step" text,
	"enrolment_id" text,
	"wave" integer,
	"variant" text,
	"place" integer DEFAULT 0 NOT NULL,
	"stream" "inlet_email_stream" NOT NULL,
	"list_id" text,
	"labels" text[] DEFAULT '{}'::text[] NOT NULL,
	"critical" boolean DEFAULT false NOT NULL,
	"caused_by_user_id" text,
	"caused_by_credential_id" text,
	"resend_of" text,
	"shows_contact_id" text,
	"language" text,
	"template_id" text,
	"template_version" integer,
	"content_version_id" text,
	"inline_content" jsonb,
	"values" jsonb,
	"subject" text,
	"store_content" boolean DEFAULT true NOT NULL,
	"content_removed_at" timestamp with time zone,
	"sender_id" text,
	"sender_domain" text NOT NULL,
	"reply_to" text,
	"priority" smallint NOT NULL,
	"scheduled_at" timestamp with time zone,
	"not_before" timestamp with time zone DEFAULT now() NOT NULL,
	"wait_reason" text,
	"state" "inlet_email_message_state" NOT NULL,
	"state_reason" text,
	"state_at" timestamp with time zone DEFAULT now() NOT NULL,
	"diagnostic" text,
	"connection_id" text,
	"on_test_connection" boolean DEFAULT false NOT NULL,
	"attempts" smallint DEFAULT 0 NOT NULL,
	"first_attempt_at" timestamp with time zone,
	"last_attempt_at" timestamp with time zone,
	"lease_expires_at" timestamp with time zone,
	"batch_id" text,
	"batch_position" smallint,
	"send_alone" boolean DEFAULT false NOT NULL,
	"repeated_at" timestamp with time zone,
	"provider_message_id" text,
	"tracked_individually" boolean DEFAULT false NOT NULL,
	"accepted_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"bounced_at" timestamp with time zone,
	"bounce_class" "inlet_email_bounce_class",
	"complained_at" timestamp with time zone,
	"first_opened_at" timestamp with time zone,
	"first_clicked_at" timestamp with time zone,
	"last_opened_at" timestamp with time zone,
	"last_clicked_at" timestamp with time zone,
	"unsubscribed_at" timestamp with time zone,
	"unsubscribe_reason" text,
	"goal_reached_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_messages_address_or_removed" CHECK ("email_messages"."address_removed" = ("email_messages"."address" is null) and ("email_messages"."address" is null) = ("email_messages"."address_normalized" is null)),
	CONSTRAINT "email_messages_one_cause" CHECK (num_nonnulls("email_messages"."caused_by_user_id", "email_messages"."caused_by_credential_id") <= 1)
);
--> statement-breakpoint
CREATE TABLE "email_opt_outs" (
	"email_database_id" text NOT NULL,
	"address_hash" text NOT NULL,
	"subject" text NOT NULL,
	"source" "inlet_email_source" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_opt_outs_email_database_id_address_hash_subject_pk" PRIMARY KEY("email_database_id","address_hash","subject")
);
--> statement-breakpoint
CREATE TABLE "email_pending_erasures" (
	"id" integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY (sequence name "email_pending_erasures_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"email_database_key" integer NOT NULL,
	"kind" text NOT NULL,
	"subject" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "email_provider_events" (
	"connection_id" text NOT NULL,
	"email_database_id" text NOT NULL,
	"event_id" text NOT NULL,
	"payload" jsonb,
	"message_id" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	"attempts" smallint DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_provider_events_connection_id_event_id_pk" PRIMARY KEY("connection_id","event_id")
);
--> statement-breakpoint
CREATE TABLE "email_recipients" (
	"contact_id" text NOT NULL,
	"sending_id" text NOT NULL,
	"step" text DEFAULT '' NOT NULL,
	"sending_kind" "inlet_email_sending_kind" NOT NULL,
	"list_id" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_recipients_contact_id_sending_id_step_pk" PRIMARY KEY("contact_id","sending_id","step")
);
--> statement-breakpoint
CREATE TABLE "email_segments" (
	"id" text PRIMARY KEY NOT NULL,
	"email_database_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"definition" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_send_batches" (
	"id" text PRIMARY KEY NOT NULL,
	"email_database_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"message_ids" text[] NOT NULL,
	"idempotency_key" text,
	"request" jsonb NOT NULL,
	"request_hash" text NOT NULL,
	"attempts" smallint DEFAULT 1 NOT NULL,
	"first_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"outcome" "inlet_email_batch_outcome",
	"resolve_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "email_senders" (
	"id" text PRIMARY KEY NOT NULL,
	"email_database_id" text NOT NULL,
	"label" text NOT NULL,
	"from_name" text NOT NULL,
	"from_address" text NOT NULL,
	"from_domain" text NOT NULL,
	"reply_to" text,
	"postal_address" text,
	"brand_id" text,
	"sample" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_stream_assignments" (
	"email_database_id" text NOT NULL,
	"stream" "inlet_email_stream" NOT NULL,
	"connection_id" text NOT NULL,
	"default_sender_id" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_stream_assignments_email_database_id_stream_pk" PRIMARY KEY("email_database_id","stream")
);
--> statement-breakpoint
CREATE TABLE "email_subscriptions" (
	"contact_id" text NOT NULL,
	"list_id" text NOT NULL,
	"state" "inlet_email_subscription_state" NOT NULL,
	"since" timestamp with time zone DEFAULT now() NOT NULL,
	"source" "inlet_email_source" NOT NULL,
	"reconfirmation_at" timestamp with time zone,
	CONSTRAINT "email_subscriptions_contact_id_list_id_pk" PRIMARY KEY("contact_id","list_id")
);
--> statement-breakpoint
CREATE TABLE "email_suppressions" (
	"email_database_id" text NOT NULL,
	"address_normalized" text NOT NULL,
	"reason" "inlet_email_suppression_reason" NOT NULL,
	"address" text NOT NULL,
	"address_hash" text NOT NULL,
	"note" text,
	"source" "inlet_email_source" NOT NULL,
	"message_id" text,
	"connection_id" text,
	"actor_user_id" text,
	"actor_credential_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lifted_at" timestamp with time zone,
	"lifted_by_user_id" text,
	"lifted_by_credential_id" text,
	"provider_entry_removed_at" timestamp with time zone,
	CONSTRAINT "email_suppressions_email_database_id_address_normalized_reason_pk" PRIMARY KEY("email_database_id","address_normalized","reason")
);
--> statement-breakpoint
CREATE TABLE "email_template_versions" (
	"template_id" text NOT NULL,
	"number" integer NOT NULL,
	"content" jsonb NOT NULL,
	"content_version_id" text NOT NULL,
	"draft_revision" integer NOT NULL,
	"restored_from" integer,
	"author_user_id" text,
	"author_credential_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_template_versions_template_id_number_pk" PRIMARY KEY("template_id","number"),
	CONSTRAINT "email_template_versions_one_actor" CHECK (num_nonnulls("email_template_versions"."author_user_id", "email_template_versions"."author_credential_id") = 1)
);
--> statement-breakpoint
CREATE TABLE "email_templates" (
	"id" text PRIMARY KEY NOT NULL,
	"email_database_id" text NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"purpose" "inlet_email_template_purpose" NOT NULL,
	"newsletter_id" text,
	"draft" jsonb NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"published_version" integer,
	"updated_by_user_id" text,
	"updated_by_credential_id" text,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_templates_one_actor" CHECK (num_nonnulls("email_templates"."updated_by_user_id", "email_templates"."updated_by_credential_id") <= 1)
);
--> statement-breakpoint
CREATE TABLE "email_warmups" (
	"id" text PRIMARY KEY NOT NULL,
	"email_database_id" text NOT NULL,
	"domain_id" text NOT NULL,
	"first_volume" integer NOT NULL,
	"target_volume" integer NOT NULL,
	"volumes" integer[] NOT NULL,
	"day" integer DEFAULT 1 NOT NULL,
	"day_date" date NOT NULL,
	"day_sent" integer DEFAULT 0 NOT NULL,
	"state" "inlet_email_warmup_state" DEFAULT 'running' NOT NULL,
	"advisory" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "email_webhook_deliveries" (
	"id" text PRIMARY KEY NOT NULL,
	"endpoint_id" text NOT NULL,
	"event" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"data" jsonb NOT NULL,
	"contact_id" text,
	"address_hash" text,
	"status" "inlet_delivery_status" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_attempt_at" timestamp with time zone,
	"response_status" integer,
	"duration_ms" integer,
	"response_text" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_webhook_endpoints" (
	"id" text PRIMARY KEY NOT NULL,
	"email_database_id" text NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"events" text[] NOT NULL,
	"list_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"streams" text[] DEFAULT '{}'::text[] NOT NULL,
	"labels" text[] DEFAULT '{}'::text[] NOT NULL,
	"secret_encrypted" text NOT NULL,
	"secret_hint" text NOT NULL,
	"previous_secret_encrypted" text,
	"previous_secret_until" timestamp with time zone,
	"paused_at" timestamp with time zone,
	"disabled_at" timestamp with time zone,
	"failing_since" timestamp with time zone,
	"last_delivery_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "analytics_cohorts" ADD CONSTRAINT "analytics_cohorts_analytics_database_id_analytics_databases_id_fk" FOREIGN KEY ("analytics_database_id") REFERENCES "public"."analytics_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_cohorts" ADD CONSTRAINT "analytics_cohorts_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_cohorts" ADD CONSTRAINT "analytics_cohorts_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_database_memberships" ADD CONSTRAINT "analytics_database_memberships_analytics_database_id_analytics_databases_id_fk" FOREIGN KEY ("analytics_database_id") REFERENCES "public"."analytics_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_database_memberships" ADD CONSTRAINT "analytics_database_memberships_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_databases" ADD CONSTRAINT "analytics_databases_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_databases" ADD CONSTRAINT "analytics_databases_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_funnels" ADD CONSTRAINT "analytics_funnels_analytics_database_id_analytics_databases_id_fk" FOREIGN KEY ("analytics_database_id") REFERENCES "public"."analytics_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_funnels" ADD CONSTRAINT "analytics_funnels_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_funnels" ADD CONSTRAINT "analytics_funnels_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_incidents" ADD CONSTRAINT "analytics_incidents_analytics_database_id_analytics_databases_id_fk" FOREIGN KEY ("analytics_database_id") REFERENCES "public"."analytics_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_submission_intent_id_submission_intents_id_fk" FOREIGN KEY ("submission_intent_id") REFERENCES "public"."submission_intents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_submission_id_submissions_id_fk" FOREIGN KEY ("submission_id") REFERENCES "public"."submissions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_feedback_database_id_feedback_databases_id_fk" FOREIGN KEY ("feedback_database_id") REFERENCES "public"."feedback_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "config_activity" ADD CONSTRAINT "config_activity_config_database_id_config_databases_id_fk" FOREIGN KEY ("config_database_id") REFERENCES "public"."config_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "config_database_memberships" ADD CONSTRAINT "config_database_memberships_config_database_id_config_databases_id_fk" FOREIGN KEY ("config_database_id") REFERENCES "public"."config_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "config_database_memberships" ADD CONSTRAINT "config_database_memberships_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "config_databases" ADD CONSTRAINT "config_databases_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "config_databases" ADD CONSTRAINT "config_databases_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "config_drafts" ADD CONSTRAINT "config_drafts_config_database_id_config_databases_id_fk" FOREIGN KEY ("config_database_id") REFERENCES "public"."config_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "config_reach" ADD CONSTRAINT "config_reach_config_database_id_config_databases_id_fk" FOREIGN KEY ("config_database_id") REFERENCES "public"."config_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "config_versions" ADD CONSTRAINT "config_versions_config_database_id_config_databases_id_fk" FOREIGN KEY ("config_database_id") REFERENCES "public"."config_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crash_database_memberships" ADD CONSTRAINT "crash_database_memberships_crash_database_id_crash_databases_id_fk" FOREIGN KEY ("crash_database_id") REFERENCES "public"."crash_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crash_database_memberships" ADD CONSTRAINT "crash_database_memberships_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crash_databases" ADD CONSTRAINT "crash_databases_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crash_databases" ADD CONSTRAINT "crash_databases_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crash_dropped_counts" ADD CONSTRAINT "crash_dropped_counts_crash_database_id_crash_databases_id_fk" FOREIGN KEY ("crash_database_id") REFERENCES "public"."crash_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crash_group_daily" ADD CONSTRAINT "crash_group_daily_crash_group_id_crash_groups_id_fk" FOREIGN KEY ("crash_group_id") REFERENCES "public"."crash_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crash_group_daily" ADD CONSTRAINT "crash_group_daily_crash_database_id_crash_databases_id_fk" FOREIGN KEY ("crash_database_id") REFERENCES "public"."crash_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crash_group_daily" ADD CONSTRAINT "crash_group_daily_release_id_crash_releases_id_fk" FOREIGN KEY ("release_id") REFERENCES "public"."crash_releases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crash_group_users" ADD CONSTRAINT "crash_group_users_crash_group_id_crash_groups_id_fk" FOREIGN KEY ("crash_group_id") REFERENCES "public"."crash_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crash_groups" ADD CONSTRAINT "crash_groups_crash_database_id_crash_databases_id_fk" FOREIGN KEY ("crash_database_id") REFERENCES "public"."crash_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crash_groups" ADD CONSTRAINT "crash_groups_resolved_in_release_id_crash_releases_id_fk" FOREIGN KEY ("resolved_in_release_id") REFERENCES "public"."crash_releases"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crash_groups" ADD CONSTRAINT "crash_groups_state_changed_by_users_id_fk" FOREIGN KEY ("state_changed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crash_groups" ADD CONSTRAINT "crash_groups_first_release_id_crash_releases_id_fk" FOREIGN KEY ("first_release_id") REFERENCES "public"."crash_releases"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crash_groups" ADD CONSTRAINT "crash_groups_last_release_id_crash_releases_id_fk" FOREIGN KEY ("last_release_id") REFERENCES "public"."crash_releases"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crash_releases" ADD CONSTRAINT "crash_releases_crash_database_id_crash_databases_id_fk" FOREIGN KEY ("crash_database_id") REFERENCES "public"."crash_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crash_reports" ADD CONSTRAINT "crash_reports_crash_database_id_crash_databases_id_fk" FOREIGN KEY ("crash_database_id") REFERENCES "public"."crash_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crash_reports" ADD CONSTRAINT "crash_reports_crash_group_id_crash_groups_id_fk" FOREIGN KEY ("crash_group_id") REFERENCES "public"."crash_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crash_reports" ADD CONSTRAINT "crash_reports_release_id_crash_releases_id_fk" FOREIGN KEY ("release_id") REFERENCES "public"."crash_releases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crash_reports" ADD CONSTRAINT "crash_reports_credential_id_project_credentials_id_fk" FOREIGN KEY ("credential_id") REFERENCES "public"."project_credentials"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "erasures" ADD CONSTRAINT "erasures_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feedback_database_memberships" ADD CONSTRAINT "feedback_database_memberships_feedback_database_id_feedback_databases_id_fk" FOREIGN KEY ("feedback_database_id") REFERENCES "public"."feedback_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feedback_database_memberships" ADD CONSTRAINT "feedback_database_memberships_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feedback_databases" ADD CONSTRAINT "feedback_databases_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feedback_databases" ADD CONSTRAINT "feedback_databases_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_drafts" ADD CONSTRAINT "form_drafts_feedback_database_id_feedback_databases_id_fk" FOREIGN KEY ("feedback_database_id") REFERENCES "public"."feedback_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_drafts" ADD CONSTRAINT "form_drafts_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_versions" ADD CONSTRAINT "form_versions_feedback_database_id_feedback_databases_id_fk" FOREIGN KEY ("feedback_database_id") REFERENCES "public"."feedback_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "form_versions" ADD CONSTRAINT "form_versions_published_by_users_id_fk" FOREIGN KEY ("published_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hosted_forms" ADD CONSTRAINT "hosted_forms_feedback_database_id_feedback_databases_id_fk" FOREIGN KEY ("feedback_database_id") REFERENCES "public"."feedback_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_feedback_database_id_feedback_databases_id_fk" FOREIGN KEY ("feedback_database_id") REFERENCES "public"."feedback_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_crash_database_id_crash_databases_id_fk" FOREIGN KEY ("crash_database_id") REFERENCES "public"."crash_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_analytics_database_id_analytics_databases_id_fk" FOREIGN KEY ("analytics_database_id") REFERENCES "public"."analytics_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_config_database_id_config_databases_id_fk" FOREIGN KEY ("config_database_id") REFERENCES "public"."config_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_redeemed_by_users_id_fk" FOREIGN KEY ("redeemed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_submission_id_submissions_id_fk" FOREIGN KEY ("submission_id") REFERENCES "public"."submissions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_crash_group_id_crash_groups_id_fk" FOREIGN KEY ("crash_group_id") REFERENCES "public"."crash_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_analytics_incident_id_analytics_incidents_id_fk" FOREIGN KEY ("analytics_incident_id") REFERENCES "public"."analytics_incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_email_incident_id_email_incidents_id_fk" FOREIGN KEY ("email_incident_id") REFERENCES "public"."email_incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_config_activity_id_config_activity_id_fk" FOREIGN KEY ("config_activity_id") REFERENCES "public"."config_activity"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_credentials" ADD CONSTRAINT "project_credentials_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_credentials" ADD CONSTRAINT "project_credentials_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_memberships" ADD CONSTRAINT "project_memberships_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_memberships" ADD CONSTRAINT "project_memberships_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "submission_intents" ADD CONSTRAINT "submission_intents_feedback_database_id_feedback_databases_id_fk" FOREIGN KEY ("feedback_database_id") REFERENCES "public"."feedback_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "submission_intents" ADD CONSTRAINT "submission_intents_form_version_id_form_versions_id_fk" FOREIGN KEY ("form_version_id") REFERENCES "public"."form_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "submission_views" ADD CONSTRAINT "submission_views_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "submission_views" ADD CONSTRAINT "submission_views_feedback_database_id_feedback_databases_id_fk" FOREIGN KEY ("feedback_database_id") REFERENCES "public"."feedback_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "submissions" ADD CONSTRAINT "submissions_feedback_database_id_feedback_databases_id_fk" FOREIGN KEY ("feedback_database_id") REFERENCES "public"."feedback_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "submissions" ADD CONSTRAINT "submissions_form_version_id_form_versions_id_fk" FOREIGN KEY ("form_version_id") REFERENCES "public"."form_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_activity" ADD CONSTRAINT "email_activity_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_attachments" ADD CONSTRAINT "email_attachments_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_attribute_keys" ADD CONSTRAINT "email_attribute_keys_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_brands" ADD CONSTRAINT "email_brands_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_brands" ADD CONSTRAINT "email_brands_logo_media_id_email_media_id_fk" FOREIGN KEY ("logo_media_id") REFERENCES "public"."email_media"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_brands" ADD CONSTRAINT "email_brands_icon_media_id_email_media_id_fk" FOREIGN KEY ("icon_media_id") REFERENCES "public"."email_media"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_confirmations" ADD CONSTRAINT "email_confirmations_contact_id_email_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."email_contacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_confirmations" ADD CONSTRAINT "email_confirmations_list_id_email_lists_id_fk" FOREIGN KEY ("list_id") REFERENCES "public"."email_lists"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_confirmations_sent" ADD CONSTRAINT "email_confirmations_sent_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_connections" ADD CONSTRAINT "email_connections_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_consent_records" ADD CONSTRAINT "email_consent_records_contact_id_email_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."email_contacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_contact_tags" ADD CONSTRAINT "email_contact_tags_contact_id_email_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."email_contacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_contacts" ADD CONSTRAINT "email_contacts_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_content_versions" ADD CONSTRAINT "email_content_versions_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_counters" ADD CONSTRAINT "email_counters_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_database_memberships" ADD CONSTRAINT "email_database_memberships_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_database_memberships" ADD CONSTRAINT "email_database_memberships_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_databases" ADD CONSTRAINT "email_databases_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_databases" ADD CONSTRAINT "email_databases_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_domains" ADD CONSTRAINT "email_domains_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_domains" ADD CONSTRAINT "email_domains_connection_id_email_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."email_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_idempotency_keys" ADD CONSTRAINT "email_idempotency_keys_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_import_problems" ADD CONSTRAINT "email_import_problems_import_id_email_imports_id_fk" FOREIGN KEY ("import_id") REFERENCES "public"."email_imports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_imports" ADD CONSTRAINT "email_imports_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_incidents" ADD CONSTRAINT "email_incidents_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_key_reach" ADD CONSTRAINT "email_key_reach_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_links" ADD CONSTRAINT "email_links_content_version_id_email_content_versions_id_fk" FOREIGN KEY ("content_version_id") REFERENCES "public"."email_content_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_list_daily" ADD CONSTRAINT "email_list_daily_list_id_email_lists_id_fk" FOREIGN KEY ("list_id") REFERENCES "public"."email_lists"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_lists" ADD CONSTRAINT "email_lists_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_lists" ADD CONSTRAINT "email_lists_sender_id_email_senders_id_fk" FOREIGN KEY ("sender_id") REFERENCES "public"."email_senders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_media" ADD CONSTRAINT "email_media_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_opt_outs" ADD CONSTRAINT "email_opt_outs_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_recipients" ADD CONSTRAINT "email_recipients_contact_id_email_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."email_contacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_segments" ADD CONSTRAINT "email_segments_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_senders" ADD CONSTRAINT "email_senders_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_senders" ADD CONSTRAINT "email_senders_brand_id_email_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."email_brands"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_stream_assignments" ADD CONSTRAINT "email_stream_assignments_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_stream_assignments" ADD CONSTRAINT "email_streams_connection_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."email_connections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_stream_assignments" ADD CONSTRAINT "email_streams_sender_fk" FOREIGN KEY ("default_sender_id") REFERENCES "public"."email_senders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_subscriptions" ADD CONSTRAINT "email_subscriptions_contact_id_email_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."email_contacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_subscriptions" ADD CONSTRAINT "email_subscriptions_list_id_email_lists_id_fk" FOREIGN KEY ("list_id") REFERENCES "public"."email_lists"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_suppressions" ADD CONSTRAINT "email_suppressions_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_template_versions" ADD CONSTRAINT "email_template_versions_template_id_email_templates_id_fk" FOREIGN KEY ("template_id") REFERENCES "public"."email_templates"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_templates" ADD CONSTRAINT "email_templates_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_warmups" ADD CONSTRAINT "email_warmups_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_warmups" ADD CONSTRAINT "email_warmups_domain_id_email_domains_id_fk" FOREIGN KEY ("domain_id") REFERENCES "public"."email_domains"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_webhook_endpoints" ADD CONSTRAINT "email_webhook_endpoints_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "analytics_cohorts_db_idx" ON "analytics_cohorts" USING btree ("analytics_database_id");--> statement-breakpoint
CREATE INDEX "analytics_database_memberships_user_idx" ON "analytics_database_memberships" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "analytics_databases_project_idx" ON "analytics_databases" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "analytics_databases_key_idx" ON "analytics_databases" USING btree ("key");--> statement-breakpoint
CREATE INDEX "analytics_event_name_deletions_key_idx" ON "analytics_event_name_deletions" USING btree ("database_key","name");--> statement-breakpoint
CREATE UNIQUE INDEX "analytics_event_names_key_name_idx" ON "analytics_event_names" USING btree ("database_key","name");--> statement-breakpoint
CREATE INDEX "analytics_funnels_db_idx" ON "analytics_funnels" USING btree ("analytics_database_id");--> statement-breakpoint
CREATE UNIQUE INDEX "analytics_incidents_open_idx" ON "analytics_incidents" USING btree ("analytics_database_id","kind") WHERE "analytics_incidents"."resolved_at" is null;--> statement-breakpoint
CREATE INDEX "analytics_incidents_db_opened_idx" ON "analytics_incidents" USING btree ("analytics_database_id","opened_at");--> statement-breakpoint
CREATE INDEX "analytics_pending_erasures_key_idx" ON "analytics_pending_erasures" USING btree ("database_key");--> statement-breakpoint
CREATE INDEX "attachments_intent_idx" ON "attachments" USING btree ("submission_intent_id");--> statement-breakpoint
CREATE INDEX "attachments_submission_idx" ON "attachments" USING btree ("submission_id");--> statement-breakpoint
CREATE INDEX "config_activity_db_created_idx" ON "config_activity" USING btree ("config_database_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "config_database_memberships_user_idx" ON "config_database_memberships" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "config_databases_project_idx" ON "config_databases" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "crash_database_memberships_user_idx" ON "crash_database_memberships" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "crash_databases_project_idx" ON "crash_databases" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "crash_group_daily_db_day_idx" ON "crash_group_daily" USING btree ("crash_database_id","day");--> statement-breakpoint
CREATE INDEX "crash_group_users_user_idx" ON "crash_group_users" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "crash_groups_fingerprint_idx" ON "crash_groups" USING btree ("crash_database_id","fingerprint");--> statement-breakpoint
CREATE INDEX "crash_groups_state_last_seen_idx" ON "crash_groups" USING btree ("crash_database_id","state","last_seen_at");--> statement-breakpoint
CREATE INDEX "crash_groups_last_seen_idx" ON "crash_groups" USING btree ("crash_database_id","last_seen_at");--> statement-breakpoint
CREATE INDEX "crash_groups_count_idx" ON "crash_groups" USING btree ("crash_database_id","count");--> statement-breakpoint
CREATE INDEX "crash_groups_first_seen_idx" ON "crash_groups" USING btree ("crash_database_id","first_seen_at");--> statement-breakpoint
CREATE INDEX "crash_groups_affected_users_idx" ON "crash_groups" USING btree ("crash_database_id","affected_users");--> statement-breakpoint
CREATE UNIQUE INDEX "crash_releases_identity_idx" ON "crash_releases" USING btree ("crash_database_id","version","build","channel");--> statement-breakpoint
CREATE UNIQUE INDEX "crash_releases_order_idx" ON "crash_releases" USING btree ("crash_database_id","order");--> statement-breakpoint
CREATE UNIQUE INDEX "crash_reports_event_idx" ON "crash_reports" USING btree ("crash_database_id","event_id");--> statement-breakpoint
CREATE INDEX "crash_reports_group_received_idx" ON "crash_reports" USING btree ("crash_database_id","crash_group_id","received_at");--> statement-breakpoint
CREATE INDEX "crash_reports_release_idx" ON "crash_reports" USING btree ("crash_database_id","release_id");--> statement-breakpoint
CREATE INDEX "crash_reports_user_idx" ON "crash_reports" USING btree ("crash_database_id","user_id");--> statement-breakpoint
CREATE INDEX "crash_reports_installation_idx" ON "crash_reports" USING btree ("crash_database_id","installation_id");--> statement-breakpoint
CREATE INDEX "crash_reports_session_idx" ON "crash_reports" USING btree ("crash_database_id","session_id");--> statement-breakpoint
CREATE INDEX "crash_reports_received_idx" ON "crash_reports" USING btree ("crash_database_id","received_at");--> statement-breakpoint
CREATE INDEX "erasures_project_idx" ON "erasures" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "feedback_database_memberships_user_idx" ON "feedback_database_memberships" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "feedback_databases_project_idx" ON "feedback_databases" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "form_versions_db_version_idx" ON "form_versions" USING btree ("feedback_database_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "hosted_forms_slug_idx" ON "hosted_forms" USING btree ("slug");--> statement-breakpoint
CREATE UNIQUE INDEX "invitations_token_idx" ON "invitations" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "notification_deliveries_next_idx" ON "notification_deliveries" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "notification_deliveries_submission_idx" ON "notification_deliveries" USING btree ("submission_id");--> statement-breakpoint
CREATE INDEX "project_credentials_project_idx" ON "project_credentials" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_credentials_secret_hash_idx" ON "project_credentials" USING btree ("secret_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "project_credentials_publishable_idx" ON "project_credentials" USING btree ("publishable_key");--> statement-breakpoint
CREATE INDEX "project_memberships_user_idx" ON "project_memberships" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "projects_created_by_idx" ON "projects" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "sessions_user_idx" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "storage_purge_queue_next_idx" ON "storage_purge_queue" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "submission_intents_token_idx" ON "submission_intents" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "submission_intents_db_idx" ON "submission_intents" USING btree ("feedback_database_id");--> statement-breakpoint
CREATE INDEX "submissions_db_created_idx" ON "submissions" USING btree ("feedback_database_id","created_at");--> statement-breakpoint
CREATE INDEX "submissions_installation_idx" ON "submissions" USING btree ("feedback_database_id","installation_id");--> statement-breakpoint
CREATE INDEX "submissions_session_idx" ON "submissions" USING btree ("feedback_database_id","session_id");--> statement-breakpoint
CREATE INDEX "submissions_user_idx" ON "submissions" USING btree ("feedback_database_id","user_id");--> statement-breakpoint
CREATE INDEX "submissions_version_idx" ON "submissions" USING btree ("form_version_id");--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_lower_idx" ON "users" USING btree (lower("email"));--> statement-breakpoint
CREATE INDEX "email_activity_db_idx" ON "email_activity" USING btree ("email_database_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "email_attachments_message_idx" ON "email_attachments" USING btree ("message_id","position");--> statement-breakpoint
CREATE INDEX "email_attachments_db_idx" ON "email_attachments" USING btree ("email_database_id");--> statement-breakpoint
CREATE INDEX "email_brands_db_idx" ON "email_brands" USING btree ("email_database_id");--> statement-breakpoint
CREATE INDEX "email_brands_logo_idx" ON "email_brands" USING btree ("logo_media_id");--> statement-breakpoint
CREATE INDEX "email_brands_icon_idx" ON "email_brands" USING btree ("icon_media_id");--> statement-breakpoint
CREATE UNIQUE INDEX "email_confirmations_secret_idx" ON "email_confirmations" USING btree ("secret_hash");--> statement-breakpoint
CREATE INDEX "email_confirmations_contact_idx" ON "email_confirmations" USING btree ("contact_id","list_id");--> statement-breakpoint
CREATE INDEX "email_confirmations_list_idx" ON "email_confirmations" USING btree ("list_id");--> statement-breakpoint
CREATE INDEX "email_connections_db_idx" ON "email_connections" USING btree ("email_database_id");--> statement-breakpoint
CREATE UNIQUE INDEX "email_connections_test_idx" ON "email_connections" USING btree ("email_database_id") WHERE "email_connections"."provider" = 'test';--> statement-breakpoint
CREATE INDEX "email_consent_records_contact_idx" ON "email_consent_records" USING btree ("contact_id","created_at");--> statement-breakpoint
CREATE INDEX "email_contact_tags_tag_idx" ON "email_contact_tags" USING btree ("email_database_id","tag_normalized","contact_id");--> statement-breakpoint
CREATE UNIQUE INDEX "email_contacts_address_idx" ON "email_contacts" USING btree ("email_database_id","address_normalized");--> statement-breakpoint
CREATE UNIQUE INDEX "email_contacts_user_idx" ON "email_contacts" USING btree ("email_database_id","user_id") WHERE "email_contacts"."user_id" is not null;--> statement-breakpoint
CREATE INDEX "email_contacts_hash_idx" ON "email_contacts" USING btree ("email_database_id","address_hash");--> statement-breakpoint
CREATE INDEX "email_contacts_former_hash_idx" ON "email_contacts" USING gin ("former_address_hashes") WHERE "email_contacts"."former_address_hashes" <> '{}';--> statement-breakpoint
CREATE INDEX "email_contacts_created_idx" ON "email_contacts" USING btree ("email_database_id","created_at","id");--> statement-breakpoint
CREATE INDEX "email_contacts_last_message_idx" ON "email_contacts" USING btree ("email_database_id","last_message_at" NULLS FIRST,"id");--> statement-breakpoint
CREATE UNIQUE INDEX "email_content_versions_hash_idx" ON "email_content_versions" USING btree ("email_database_id","hash");--> statement-breakpoint
CREATE INDEX "email_content_versions_sending_idx" ON "email_content_versions" USING btree ("sending_id");--> statement-breakpoint
CREATE INDEX "email_counters_day_idx" ON "email_counters" USING btree ("email_database_id","dimension","day");--> statement-breakpoint
CREATE INDEX "email_database_memberships_user_idx" ON "email_database_memberships" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "email_databases_project_idx" ON "email_databases" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "email_databases_key_idx" ON "email_databases" USING btree ("key");--> statement-breakpoint
CREATE UNIQUE INDEX "email_domains_name_idx" ON "email_domains" USING btree ("connection_id","name");--> statement-breakpoint
CREATE INDEX "email_domains_db_idx" ON "email_domains" USING btree ("email_database_id","name");--> statement-breakpoint
CREATE INDEX "email_domains_check_idx" ON "email_domains" USING btree ("next_check_at");--> statement-breakpoint
CREATE INDEX "email_idempotency_keys_expiry_idx" ON "email_idempotency_keys" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "email_imports_db_idx" ON "email_imports" USING btree ("email_database_id","created_at");--> statement-breakpoint
CREATE INDEX "email_imports_open_idx" ON "email_imports" USING btree ("created_at") WHERE "email_imports"."files_deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "email_incidents_open_idx" ON "email_incidents" USING btree ("email_database_id","kind","subject") WHERE "email_incidents"."closed_at" is null;--> statement-breakpoint
CREATE INDEX "email_incidents_db_idx" ON "email_incidents" USING btree ("email_database_id","opened_at");--> statement-breakpoint
CREATE UNIQUE INDEX "email_links_place_idx" ON "email_links" USING btree ("content_version_id","language","variant","position");--> statement-breakpoint
CREATE UNIQUE INDEX "email_lists_key_idx" ON "email_lists" USING btree ("email_database_id","key");--> statement-breakpoint
CREATE INDEX "email_lists_sender_idx" ON "email_lists" USING btree ("sender_id");--> statement-breakpoint
CREATE UNIQUE INDEX "email_media_public_key_idx" ON "email_media" USING btree ("public_key");--> statement-breakpoint
CREATE INDEX "email_media_db_idx" ON "email_media" USING btree ("email_database_id","created_at");--> statement-breakpoint
CREATE INDEX "email_message_events_message_idx" ON "email_message_events" USING btree ("message_id") WHERE "email_message_events"."message_id" is not null;--> statement-breakpoint
CREATE INDEX "email_message_events_copy_idx" ON "email_message_events" USING btree ("recorded_at") WHERE not "email_message_events"."copied_to_event_store";--> statement-breakpoint
CREATE INDEX "email_messages_log_idx" ON "email_messages" USING btree ("email_database_id","created_at","id");--> statement-breakpoint
CREATE INDEX "email_messages_state_idx" ON "email_messages" USING btree ("email_database_id","state","created_at","id") WHERE "email_messages"."state" in ('accepted', 'bounced', 'failed', 'unknown', 'canceled', 'skipped');--> statement-breakpoint
CREATE INDEX "email_messages_stream_idx" ON "email_messages" USING btree ("email_database_id","stream","created_at","id") WHERE "email_messages"."stream" <> 'transactional';--> statement-breakpoint
CREATE INDEX "email_messages_contact_idx" ON "email_messages" USING btree ("contact_id","created_at") WHERE "email_messages"."contact_id" is not null;--> statement-breakpoint
CREATE INDEX "email_messages_shows_idx" ON "email_messages" USING btree ("shows_contact_id") WHERE "email_messages"."shows_contact_id" is not null;--> statement-breakpoint
CREATE INDEX "email_messages_tracked_idx" ON "email_messages" USING btree ("contact_id","accepted_at") WHERE "email_messages"."tracked_individually";--> statement-breakpoint
CREATE INDEX "email_messages_opened_idx" ON "email_messages" USING btree ("contact_id","last_opened_at") WHERE "email_messages"."last_opened_at" is not null;--> statement-breakpoint
CREATE INDEX "email_messages_clicked_idx" ON "email_messages" USING btree ("contact_id","last_clicked_at") WHERE "email_messages"."last_clicked_at" is not null;--> statement-breakpoint
CREATE INDEX "email_messages_address_idx" ON "email_messages" USING hash ("address_normalized");--> statement-breakpoint
CREATE INDEX "email_messages_reply_to_idx" ON "email_messages" USING btree (lower("reply_to")) WHERE "email_messages"."reply_to" is not null;--> statement-breakpoint
CREATE INDEX "email_messages_sending_idx" ON "email_messages" USING btree ("sending_id","created_at") WHERE "email_messages"."sending_id" is not null;--> statement-breakpoint
CREATE INDEX "email_messages_provider_idx" ON "email_messages" USING hash ("provider_message_id");--> statement-breakpoint
CREATE INDEX "email_messages_labels_idx" ON "email_messages" USING gin ("labels") WHERE "email_messages"."labels" <> '{}';--> statement-breakpoint
CREATE INDEX "email_messages_queue_idx" ON "email_messages" USING btree ("email_database_id","priority","not_before","place") WHERE "email_messages"."state" = 'queued';--> statement-breakpoint
CREATE INDEX "email_messages_bound_idx" ON "email_messages" USING btree ("connection_id","priority","not_before","place") WHERE "email_messages"."state" = 'queued' and "email_messages"."connection_id" is not null;--> statement-breakpoint
CREATE INDEX "email_messages_lease_idx" ON "email_messages" USING btree ("lease_expires_at") WHERE "email_messages"."state" = 'sending';--> statement-breakpoint
CREATE INDEX "email_messages_pending_idx" ON "email_messages" USING btree ("email_database_id","sending_id","wave","place") WHERE "email_messages"."state" = 'pending';--> statement-breakpoint
CREATE INDEX "email_messages_content_idx" ON "email_messages" USING btree ("email_database_id",coalesce("last_attempt_at", "state_at")) WHERE "email_messages"."content_removed_at" is null and "email_messages"."state" not in ('pending', 'queued', 'sending');--> statement-breakpoint
CREATE INDEX "email_messages_secret_content_idx" ON "email_messages" USING btree (coalesce("scheduled_at", "created_at")) WHERE "email_messages"."content_removed_at" is null and not "email_messages"."store_content";--> statement-breakpoint
CREATE UNIQUE INDEX "email_messages_once_idx" ON "email_messages" USING btree ("sending_id","contact_id") WHERE "email_messages"."sending_kind" in ('issue', 'campaign') and "email_messages"."contact_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "email_messages_step_once_idx" ON "email_messages" USING btree ("enrolment_id","step") WHERE "email_messages"."sending_kind" = 'flow';--> statement-breakpoint
CREATE INDEX "email_pending_erasures_open_idx" ON "email_pending_erasures" USING btree ("email_database_key") WHERE "email_pending_erasures"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "email_provider_events_due_idx" ON "email_provider_events" USING btree ("next_attempt_at") WHERE "email_provider_events"."processed_at" is null;--> statement-breakpoint
CREATE INDEX "email_provider_events_received_idx" ON "email_provider_events" USING btree ("email_database_id","received_at");--> statement-breakpoint
CREATE INDEX "email_provider_events_message_idx" ON "email_provider_events" USING btree ("message_id") WHERE "email_provider_events"."message_id" is not null;--> statement-breakpoint
CREATE INDEX "email_recipients_sending_idx" ON "email_recipients" USING btree ("sending_id","contact_id");--> statement-breakpoint
CREATE INDEX "email_segments_db_idx" ON "email_segments" USING btree ("email_database_id");--> statement-breakpoint
CREATE INDEX "email_send_batches_db_idx" ON "email_send_batches" USING btree ("email_database_id","first_attempt_at");--> statement-breakpoint
CREATE INDEX "email_send_batches_open_idx" ON "email_send_batches" USING btree ("resolve_at") WHERE "email_send_batches"."resolve_at" is not null;--> statement-breakpoint
CREATE INDEX "email_senders_db_idx" ON "email_senders" USING btree ("email_database_id");--> statement-breakpoint
CREATE INDEX "email_senders_brand_idx" ON "email_senders" USING btree ("brand_id");--> statement-breakpoint
CREATE INDEX "email_stream_assignments_connection_idx" ON "email_stream_assignments" USING btree ("connection_id");--> statement-breakpoint
CREATE INDEX "email_stream_assignments_sender_idx" ON "email_stream_assignments" USING btree ("default_sender_id");--> statement-breakpoint
CREATE INDEX "email_subscriptions_list_idx" ON "email_subscriptions" USING btree ("list_id","state","since");--> statement-breakpoint
CREATE INDEX "email_suppressions_created_idx" ON "email_suppressions" USING btree ("email_database_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "email_templates_key_idx" ON "email_templates" USING btree ("email_database_id","key");--> statement-breakpoint
CREATE INDEX "email_warmups_db_idx" ON "email_warmups" USING btree ("email_database_id");--> statement-breakpoint
CREATE INDEX "email_warmups_domain_idx" ON "email_warmups" USING btree ("domain_id");--> statement-breakpoint
CREATE UNIQUE INDEX "email_warmups_open_idx" ON "email_warmups" USING btree ("domain_id") WHERE "email_warmups"."state" <> 'ended';--> statement-breakpoint
CREATE INDEX "email_webhook_deliveries_due_idx" ON "email_webhook_deliveries" USING btree ("endpoint_id","next_attempt_at") WHERE "email_webhook_deliveries"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "email_webhook_deliveries_endpoint_idx" ON "email_webhook_deliveries" USING btree ("endpoint_id","created_at");--> statement-breakpoint
CREATE INDEX "email_webhook_deliveries_failed_idx" ON "email_webhook_deliveries" USING btree ("endpoint_id","created_at") WHERE "email_webhook_deliveries"."status" = 'failed';--> statement-breakpoint
CREATE INDEX "email_webhook_deliveries_address_idx" ON "email_webhook_deliveries" USING hash ("address_hash") WHERE "email_webhook_deliveries"."address_hash" is not null;--> statement-breakpoint
CREATE INDEX "email_webhook_endpoints_db_idx" ON "email_webhook_endpoints" USING btree ("email_database_id");