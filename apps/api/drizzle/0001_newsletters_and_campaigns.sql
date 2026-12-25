CREATE TYPE "public"."inlet_email_sending_state" AS ENUM('draft', 'scheduled', 'held', 'sending', 'paused', 'sent', 'stopped', 'failed');--> statement-breakpoint
ALTER TYPE "public"."inlet_delivery_kind" ADD VALUE 'email_sending_finished';--> statement-breakpoint
ALTER TYPE "public"."inlet_delivery_kind" ADD VALUE 'email_sending_paused';--> statement-breakpoint
ALTER TYPE "public"."inlet_delivery_kind" ADD VALUE 'email_sending_held';--> statement-breakpoint
ALTER TYPE "public"."inlet_delivery_kind" ADD VALUE 'email_sending_failed';--> statement-breakpoint
ALTER TYPE "public"."inlet_delivery_kind" ADD VALUE 'email_automatic_held';--> statement-breakpoint
CREATE TABLE "email_audience" (
	"sending_id" text NOT NULL,
	"contact_id" text NOT NULL,
	"place" integer NOT NULL,
	"held_out" boolean DEFAULT false NOT NULL,
	"in_test" boolean DEFAULT false NOT NULL,
	"capped" boolean DEFAULT false NOT NULL,
	"variant" text,
	"language" text,
	"started_at" timestamp with time zone,
	"goal_reached_at" timestamp with time zone,
	CONSTRAINT "email_audience_sending_id_contact_id_pk" PRIMARY KEY("sending_id","contact_id")
);
--> statement-breakpoint
CREATE TABLE "email_custom_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email_database_id" text NOT NULL,
	"event_id" text NOT NULL,
	"contact_id" text NOT NULL,
	"name" text NOT NULL,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_event_names" (
	"email_database_id" text NOT NULL,
	"name" text NOT NULL,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"first_used_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_event_names_email_database_id_name_pk" PRIMARY KEY("email_database_id","name")
);
--> statement-breakpoint
CREATE TABLE "email_newsletter_slugs" (
	"slug" text PRIMARY KEY NOT NULL,
	"newsletter_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_newsletters" (
	"id" text PRIMARY KEY NOT NULL,
	"email_database_id" text NOT NULL,
	"list_id" text NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"sender_id" text,
	"brand_id" text,
	"timezone" text NOT NULL,
	"default_language" text NOT NULL,
	"languages" text[] DEFAULT '{}'::text[] NOT NULL,
	"words" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"pages" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"embedding" "inlet_embedding" DEFAULT 'anywhere' NOT NULL,
	"embed_origins" text[] DEFAULT '{}'::text[] NOT NULL,
	"asks" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"frequency_cap" boolean DEFAULT false NOT NULL,
	"quiet_hours" boolean DEFAULT false NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_page_counters" (
	"newsletter_id" text NOT NULL,
	"issue_id" text DEFAULT '' NOT NULL,
	"language" text NOT NULL,
	"placement" text NOT NULL,
	"referrer" text DEFAULT '' NOT NULL,
	"day" date NOT NULL,
	"views" integer DEFAULT 0 NOT NULL,
	"presses" integer DEFAULT 0 NOT NULL,
	"button_presses" integer DEFAULT 0 NOT NULL,
	"shares" integer DEFAULT 0 NOT NULL,
	"sign_ups" integer DEFAULT 0 NOT NULL,
	"confirmed" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "email_page_counters_pk" PRIMARY KEY("newsletter_id","issue_id","language","placement","referrer","day")
);
--> statement-breakpoint
CREATE TABLE "email_sendings" (
	"id" text PRIMARY KEY NOT NULL,
	"email_database_id" text NOT NULL,
	"kind" "inlet_email_sending_kind" NOT NULL,
	"state" "inlet_email_sending_state" DEFAULT 'draft' NOT NULL,
	"name" text NOT NULL,
	"key" text,
	"draft" jsonb NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"version" jsonb,
	"version_revision" integer,
	"content_version_id" text,
	"stream" "inlet_email_stream",
	"list_id" text,
	"segment_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"newsletter_id" text,
	"slug" text,
	"public" boolean DEFAULT true NOT NULL,
	"web" jsonb,
	"web_published_at" timestamp with time zone,
	"web_corrected_at" timestamp with time zone,
	"web_removed_at" timestamp with time zone,
	"scheduled_at" timestamp with time zone,
	"scheduled_local" text,
	"scheduled_timezone" text,
	"confirmed_count" integer,
	"started_by_user_id" text,
	"started_by_credential_id" text,
	"held_reason" text,
	"held_at" timestamp with time zone,
	"held_details" jsonb,
	"paused_by" text,
	"paused_until" timestamp with time zone,
	"paused_figures" jsonb,
	"salt" text,
	"audience_size" integer,
	"held_out" integer DEFAULT 0 NOT NULL,
	"test_size" integer DEFAULT 0 NOT NULL,
	"left_out" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"staged_place" integer DEFAULT 0 NOT NULL,
	"staged_at" timestamp with time zone,
	"released_place" integer DEFAULT 0 NOT NULL,
	"next_wave_at" timestamp with time zone,
	"winner" text,
	"winner_by" text,
	"winner_at" timestamp with time zone,
	"guard_since" timestamp with time zone,
	"goal_until" timestamp with time zone,
	"goal_figures" jsonb,
	"follows_id" text,
	"follows_what" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"archived_at" timestamp with time zone,
	"updated_by_user_id" text,
	"updated_by_credential_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_sendings_kind" CHECK ("email_sendings"."kind" in ('issue', 'campaign') and ("email_sendings"."kind" = 'issue') = ("email_sendings"."newsletter_id" is not null)),
	CONSTRAINT "email_sendings_one_starter" CHECK (num_nonnulls("email_sendings"."started_by_user_id", "email_sendings"."started_by_credential_id") <= 1),
	CONSTRAINT "email_sendings_one_actor" CHECK (num_nonnulls("email_sendings"."updated_by_user_id", "email_sendings"."updated_by_credential_id") <= 1)
);
--> statement-breakpoint
CREATE TABLE "email_waves" (
	"sending_id" text NOT NULL,
	"number" integer NOT NULL,
	"from_place" integer NOT NULL,
	"to_place" integer NOT NULL,
	"people" integer NOT NULL,
	"released_by_user_id" text,
	"released_by_credential_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"released_at" timestamp with time zone,
	"handed_over_at" timestamp with time zone,
	CONSTRAINT "email_waves_sending_id_number_pk" PRIMARY KEY("sending_id","number"),
	CONSTRAINT "email_waves_one_actor" CHECK (num_nonnulls("email_waves"."released_by_user_id", "email_waves"."released_by_credential_id") <= 1)
);
--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD COLUMN "email_activity_id" integer;--> statement-breakpoint
ALTER TABLE "email_content_versions" ADD COLUMN "sender_names" jsonb;--> statement-breakpoint
ALTER TABLE "email_content_versions" ADD COLUMN "link_params" jsonb;--> statement-breakpoint
ALTER TABLE "email_databases" ADD COLUMN "cap_messages" integer;--> statement-breakpoint
ALTER TABLE "email_databases" ADD COLUMN "cap_days" integer;--> statement-breakpoint
ALTER TABLE "email_databases" ADD COLUMN "quiet_from" integer;--> statement-breakpoint
ALTER TABLE "email_databases" ADD COLUMN "quiet_to" integer;--> statement-breakpoint
ALTER TABLE "email_databases" ADD COLUMN "analytics_database_id" text;--> statement-breakpoint
ALTER TABLE "email_databases" ADD COLUMN "analytics_linked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "email_databases" ADD COLUMN "custom_event_months" integer DEFAULT 13 NOT NULL;--> statement-breakpoint
ALTER TABLE "email_lists" ADD COLUMN "welcome_on" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "email_lists" ADD COLUMN "welcome_draft" jsonb;--> statement-breakpoint
ALTER TABLE "email_lists" ADD COLUMN "welcome_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "email_lists" ADD COLUMN "welcome_version_id" text;--> statement-breakpoint
ALTER TABLE "email_lists" ADD COLUMN "welcome_published_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "email_lists" ADD COLUMN "welcome_published_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "email_messages" ADD COLUMN "counts_toward_cap" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "email_audience" ADD CONSTRAINT "email_audience_sending_id_email_sendings_id_fk" FOREIGN KEY ("sending_id") REFERENCES "public"."email_sendings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_audience" ADD CONSTRAINT "email_audience_contact_id_email_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."email_contacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_event_names" ADD CONSTRAINT "email_event_names_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_newsletter_slugs" ADD CONSTRAINT "email_newsletter_slugs_newsletter_id_email_newsletters_id_fk" FOREIGN KEY ("newsletter_id") REFERENCES "public"."email_newsletters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_newsletters" ADD CONSTRAINT "email_newsletters_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_newsletters" ADD CONSTRAINT "email_newsletters_list_id_email_lists_id_fk" FOREIGN KEY ("list_id") REFERENCES "public"."email_lists"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_newsletters" ADD CONSTRAINT "email_newsletters_sender_id_email_senders_id_fk" FOREIGN KEY ("sender_id") REFERENCES "public"."email_senders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_newsletters" ADD CONSTRAINT "email_newsletters_brand_id_email_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."email_brands"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_page_counters" ADD CONSTRAINT "email_page_counters_newsletter_id_email_newsletters_id_fk" FOREIGN KEY ("newsletter_id") REFERENCES "public"."email_newsletters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_sendings" ADD CONSTRAINT "email_sendings_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_sendings" ADD CONSTRAINT "email_sendings_newsletter_id_email_newsletters_id_fk" FOREIGN KEY ("newsletter_id") REFERENCES "public"."email_newsletters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_waves" ADD CONSTRAINT "email_waves_sending_id_email_sendings_id_fk" FOREIGN KEY ("sending_id") REFERENCES "public"."email_sendings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "email_audience_place_idx" ON "email_audience" USING btree ("sending_id","place");--> statement-breakpoint
CREATE INDEX "email_audience_contact_idx" ON "email_audience" USING btree ("contact_id");--> statement-breakpoint
CREATE UNIQUE INDEX "email_custom_events_event_idx" ON "email_custom_events" USING btree ("email_database_id","event_id");--> statement-breakpoint
CREATE INDEX "email_custom_events_contact_idx" ON "email_custom_events" USING btree ("contact_id","occurred_at");--> statement-breakpoint
CREATE INDEX "email_custom_events_recorded_idx" ON "email_custom_events" USING btree ("email_database_id","recorded_at");--> statement-breakpoint
CREATE INDEX "email_newsletter_slugs_newsletter_idx" ON "email_newsletter_slugs" USING btree ("newsletter_id");--> statement-breakpoint
CREATE UNIQUE INDEX "email_newsletters_list_idx" ON "email_newsletters" USING btree ("list_id");--> statement-breakpoint
CREATE UNIQUE INDEX "email_newsletters_slug_idx" ON "email_newsletters" USING btree ("slug");--> statement-breakpoint
CREATE INDEX "email_newsletters_db_idx" ON "email_newsletters" USING btree ("email_database_id");--> statement-breakpoint
CREATE INDEX "email_newsletters_sender_idx" ON "email_newsletters" USING btree ("sender_id");--> statement-breakpoint
CREATE INDEX "email_newsletters_brand_idx" ON "email_newsletters" USING btree ("brand_id");--> statement-breakpoint
CREATE INDEX "email_sendings_state_idx" ON "email_sendings" USING btree ("email_database_id","state");--> statement-breakpoint
CREATE UNIQUE INDEX "email_sendings_slug_idx" ON "email_sendings" USING btree ("newsletter_id","slug");--> statement-breakpoint
CREATE INDEX "email_sendings_open_idx" ON "email_sendings" USING btree ("email_database_id") WHERE "email_sendings"."finished_at" is null and "email_sendings"."state" <> 'draft';--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_email_activity_id_email_activity_id_fk" FOREIGN KEY ("email_activity_id") REFERENCES "public"."email_activity"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_databases" ADD CONSTRAINT "email_databases_analytics_database_id_analytics_databases_id_fk" FOREIGN KEY ("analytics_database_id") REFERENCES "public"."analytics_databases"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notification_deliveries_email_activity_idx" ON "notification_deliveries" USING btree ("email_activity_id") WHERE "notification_deliveries"."email_activity_id" is not null;--> statement-breakpoint
CREATE INDEX "email_databases_analytics_idx" ON "email_databases" USING btree ("analytics_database_id");--> statement-breakpoint
CREATE INDEX "email_message_events_analytics_idx" ON "email_message_events" USING btree ("recorded_at") WHERE "email_message_events"."copied_to_analytics" = false;--> statement-breakpoint
CREATE INDEX "email_messages_wave_idx" ON "email_messages" USING btree ("sending_id","wave") WHERE "email_messages"."state" in ('queued', 'sending') and "email_messages"."sending_kind" in ('issue', 'campaign');--> statement-breakpoint
CREATE INDEX "email_messages_cap_idx" ON "email_messages" USING btree ("contact_id",coalesce("last_attempt_at", "state_at")) WHERE "email_messages"."counts_toward_cap";--> statement-breakpoint
CREATE INDEX "email_messages_goal_idx" ON "email_messages" USING btree ("contact_id","goal_reached_at") WHERE "email_messages"."goal_reached_at" is not null;