CREATE TYPE "public"."inlet_email_inbound_state" AS ENUM('stored', 'fetched', 'done', 'failed');--> statement-breakpoint
CREATE TYPE "public"."inlet_email_receiving_state" AS ENUM('pending', 'found', 'lost');--> statement-breakpoint
CREATE TYPE "public"."inlet_support_delivery_state" AS ENUM('waiting', 'sent', 'delivered', 'bounced', 'failed', 'unknown', 'canceled');--> statement-breakpoint
ALTER TYPE "public"."inlet_delivery_kind" ADD VALUE 'support_channel_problem';--> statement-breakpoint
ALTER TYPE "public"."inlet_email_sending_kind" ADD VALUE 'support';--> statement-breakpoint
ALTER TYPE "public"."inlet_support_channel" ADD VALUE 'email';--> statement-breakpoint
ALTER TYPE "public"."inlet_support_email_certainty" ADD VALUE 'verified';--> statement-breakpoint
ALTER TYPE "public"."inlet_support_source" ADD VALUE 'email';--> statement-breakpoint
ALTER TYPE "public"."inlet_support_source" ADD VALUE 'submission';--> statement-breakpoint
CREATE TABLE "email_inbound_mail" (
	"id" text PRIMARY KEY NOT NULL,
	"email_database_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"provider_message_id" text NOT NULL,
	"recipient" text NOT NULL,
	"notice" jsonb,
	"verdicts" jsonb,
	"storage_key" text,
	"bytes" integer,
	"state" "inlet_email_inbound_state" DEFAULT 'stored' NOT NULL,
	"attempts" smallint DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"problem" text,
	"consumer" text,
	"consumer_database_id" text,
	"outcome" text,
	"forgotten_at" timestamp with time zone,
	"received_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_receiving_domains" (
	"id" text PRIMARY KEY NOT NULL,
	"email_database_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"name" text NOT NULL,
	"state" "inlet_email_receiving_state" DEFAULT 'pending' NOT NULL,
	"mx_host" text,
	"mx_priority" integer,
	"mx_found" jsonb,
	"zone" text,
	"problems" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"problems_read_at" timestamp with time zone,
	"set_up_began_at" timestamp with time zone,
	"set_up_at" timestamp with time zone,
	"found_at" timestamp with time zone,
	"last_found_at" timestamp with time zone,
	"last_check_at" timestamp with time zone,
	"next_check_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_mail_at" timestamp with time zone,
	"unknown_mail" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "support_addresses" (
	"id" text PRIMARY KEY NOT NULL,
	"support_database_id" text NOT NULL,
	"receiving_domain_id" text NOT NULL,
	"address" text NOT NULL,
	"name" text NOT NULL,
	"tag_ids" text[] DEFAULT '{}' NOT NULL,
	"forwarding_opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_mail_at" timestamp with time zone,
	"test_token" text,
	"test_sent_at" timestamp with time zone,
	"test_received_at" timestamp with time zone,
	"test_back_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "support_deliveries" (
	"entry_id" text NOT NULL,
	"participant_id" text NOT NULL,
	"channel" "inlet_support_channel" NOT NULL,
	"support_database_id" text NOT NULL,
	"message_id" text,
	"state" "inlet_support_delivery_state" DEFAULT 'waiting' NOT NULL,
	"reason" text,
	"state_at" timestamp with time zone DEFAULT now() NOT NULL,
	"due_at" timestamp with time zone,
	"read_at" timestamp with time zone,
	"failure_told_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "support_deliveries_entry_id_participant_id_channel_pk" PRIMARY KEY("entry_id","participant_id","channel")
);
--> statement-breakpoint
CREATE TABLE "support_emails" (
	"message_id" text PRIMARY KEY NOT NULL,
	"support_database_id" text NOT NULL,
	"kind" text NOT NULL,
	"conversation_id" text,
	"participant_id" text,
	"entry_ids" text[] NOT NULL,
	"sender" jsonb NOT NULL,
	"subject" text NOT NULL,
	"headers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"reply_domain" text,
	"introduces" boolean DEFAULT false NOT NULL,
	"text" text,
	"provider_message_id" text,
	"moved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "support_submission_links" (
	"support_database_id" text NOT NULL,
	"submission_id" text NOT NULL,
	"feedback_database_id" text NOT NULL,
	"conversation_id" text,
	"rule_id" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"problem" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "support_submission_links_support_database_id_submission_id_pk" PRIMARY KEY("support_database_id","submission_id")
);
--> statement-breakpoint
CREATE TABLE "support_submission_rules" (
	"id" text PRIMARY KEY NOT NULL,
	"support_database_id" text NOT NULL,
	"feedback_database_id" text NOT NULL,
	"question_id" text,
	"option_ids" text[],
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "support_submission_rules_options" CHECK (("support_submission_rules"."question_id" is null) = ("support_submission_rules"."option_ids" is null))
);
--> statement-breakpoint
ALTER TABLE "email_connections" ADD COLUMN "mail_read_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "support_attachments" ADD COLUMN "content_id" text;--> statement-breakpoint
ALTER TABLE "support_databases" ADD COLUMN "email_database_id" text;--> statement-breakpoint
ALTER TABLE "support_databases" ADD COLUMN "email_sender_id" text;--> statement-breakpoint
ALTER TABLE "support_databases" ADD COLUMN "receiving_domain_id" text;--> statement-breakpoint
ALTER TABLE "support_databases" ADD COLUMN "email_delay_minutes" integer DEFAULT 10 NOT NULL;--> statement-breakpoint
ALTER TABLE "support_databases" ADD COLUMN "acknowledges" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "support_databases" ADD COLUMN "acknowledgements" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "support_databases" ADD COLUMN "common_signature" text;--> statement-breakpoint
ALTER TABLE "support_databases" ADD COLUMN "channel_problem" text;--> statement-breakpoint
ALTER TABLE "support_databases" ADD COLUMN "channel_problem_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "support_databases" ADD COLUMN "released_hold_label" text;--> statement-breakpoint
ALTER TABLE "support_databases" ADD COLUMN "hold_label" text;--> statement-breakpoint
ALTER TABLE "support_databases" ADD COLUMN "hold_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "support_databases" ADD COLUMN "hold_last_activity_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "support_databases" ADD COLUMN "hold_labels_in" bigint;--> statement-breakpoint
ALTER TABLE "support_entries" ADD COLUMN "verdict" text;--> statement-breakpoint
ALTER TABLE "support_entries" ADD COLUMN "sender_address" text;--> statement-breakpoint
ALTER TABLE "support_entries" ADD COLUMN "mail_fault" text;--> statement-breakpoint
ALTER TABLE "support_entries" ADD COLUMN "automatic" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "support_entries" ADD COLUMN "folded_reason" text;--> statement-breakpoint
ALTER TABLE "support_entries" ADD COLUMN "folded_text" text;--> statement-breakpoint
ALTER TABLE "support_entries" ADD COLUMN "cc" text[];--> statement-breakpoint
ALTER TABLE "support_entries" ADD COLUMN "html_key" text;--> statement-breakpoint
ALTER TABLE "support_entries" ADD COLUMN "inbound_id" text;--> statement-breakpoint
ALTER TABLE "support_entries" ADD COLUMN "email_message_id" text;--> statement-breakpoint
ALTER TABLE "support_entries" ADD COLUMN "left_out" jsonb;--> statement-breakpoint
ALTER TABLE "support_entries" ADD COLUMN "signature" text;--> statement-breakpoint
ALTER TABLE "support_members" ADD COLUMN "signature" text;--> statement-breakpoint
ALTER TABLE "support_participants" ADD COLUMN "reply_hash" text;--> statement-breakpoint
ALTER TABLE "support_participants" ADD COLUMN "added_by" text;--> statement-breakpoint
ALTER TABLE "support_participants" ADD COLUMN "added_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "support_participants" ADD COLUMN "removed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "support_participants" ADD COLUMN "merged_from" text;--> statement-breakpoint
ALTER TABLE "email_inbound_mail" ADD CONSTRAINT "email_inbound_mail_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_receiving_domains" ADD CONSTRAINT "email_receiving_domains_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_receiving_domains" ADD CONSTRAINT "email_receiving_domains_connection_id_email_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."email_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_addresses" ADD CONSTRAINT "support_addresses_support_database_id_support_databases_id_fk" FOREIGN KEY ("support_database_id") REFERENCES "public"."support_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_addresses" ADD CONSTRAINT "support_addresses_receiving_domain_id_email_receiving_domains_id_fk" FOREIGN KEY ("receiving_domain_id") REFERENCES "public"."email_receiving_domains"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_deliveries" ADD CONSTRAINT "support_deliveries_entry_id_support_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."support_entries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_deliveries" ADD CONSTRAINT "support_deliveries_participant_id_support_participants_id_fk" FOREIGN KEY ("participant_id") REFERENCES "public"."support_participants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_deliveries" ADD CONSTRAINT "support_deliveries_support_database_id_support_databases_id_fk" FOREIGN KEY ("support_database_id") REFERENCES "public"."support_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_emails" ADD CONSTRAINT "support_emails_support_database_id_support_databases_id_fk" FOREIGN KEY ("support_database_id") REFERENCES "public"."support_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_emails" ADD CONSTRAINT "support_emails_conversation_id_support_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."support_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_submission_links" ADD CONSTRAINT "support_submission_links_conversation_id_support_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."support_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_submission_rules" ADD CONSTRAINT "support_submission_rules_support_database_id_support_databases_id_fk" FOREIGN KEY ("support_database_id") REFERENCES "public"."support_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_submission_rules" ADD CONSTRAINT "support_submission_rules_feedback_database_id_feedback_databases_id_fk" FOREIGN KEY ("feedback_database_id") REFERENCES "public"."feedback_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_submission_rules" ADD CONSTRAINT "support_submission_rules_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "email_inbound_mail_once_idx" ON "email_inbound_mail" USING btree ("connection_id","provider_message_id","recipient");--> statement-breakpoint
CREATE INDEX "email_inbound_mail_due_idx" ON "email_inbound_mail" USING btree ("next_attempt_at") WHERE "email_inbound_mail"."state" in ('stored', 'fetched') or "email_inbound_mail"."forgotten_at" is null;--> statement-breakpoint
CREATE INDEX "email_inbound_mail_db_idx" ON "email_inbound_mail" USING btree ("email_database_id","created_at");--> statement-breakpoint
CREATE INDEX "email_inbound_mail_storage_idx" ON "email_inbound_mail" USING btree ("storage_key") WHERE "email_inbound_mail"."storage_key" is not null;--> statement-breakpoint
CREATE INDEX "email_inbound_mail_consumer_idx" ON "email_inbound_mail" USING btree ("consumer_database_id","created_at") WHERE "email_inbound_mail"."consumer_database_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "email_receiving_domains_name_idx" ON "email_receiving_domains" USING btree ("name");--> statement-breakpoint
CREATE INDEX "email_receiving_domains_db_idx" ON "email_receiving_domains" USING btree ("email_database_id");--> statement-breakpoint
CREATE INDEX "email_receiving_domains_connection_idx" ON "email_receiving_domains" USING btree ("connection_id");--> statement-breakpoint
CREATE INDEX "email_receiving_domains_check_idx" ON "email_receiving_domains" USING btree ("next_check_at");--> statement-breakpoint
CREATE UNIQUE INDEX "support_addresses_address_idx" ON "support_addresses" USING btree ("address");--> statement-breakpoint
CREATE INDEX "support_addresses_db_idx" ON "support_addresses" USING btree ("support_database_id");--> statement-breakpoint
CREATE INDEX "support_addresses_domain_idx" ON "support_addresses" USING btree ("receiving_domain_id");--> statement-breakpoint
CREATE INDEX "support_deliveries_participant_idx" ON "support_deliveries" USING btree ("participant_id");--> statement-breakpoint
CREATE INDEX "support_deliveries_message_idx" ON "support_deliveries" USING btree ("message_id") WHERE "support_deliveries"."message_id" is not null;--> statement-breakpoint
CREATE INDEX "support_deliveries_waiting_idx" ON "support_deliveries" USING btree ("due_at") WHERE "support_deliveries"."state" = 'waiting';--> statement-breakpoint
CREATE INDEX "support_deliveries_unsettled_idx" ON "support_deliveries" USING btree ("state","state_at") WHERE "support_deliveries"."state" = 'sent' or ("support_deliveries"."state" in ('bounced', 'failed') and "support_deliveries"."failure_told_at" is null);--> statement-breakpoint
CREATE INDEX "support_deliveries_db_idx" ON "support_deliveries" USING btree ("support_database_id");--> statement-breakpoint
CREATE INDEX "support_emails_db_idx" ON "support_emails" USING btree ("support_database_id","created_at");--> statement-breakpoint
CREATE INDEX "support_emails_conversation_idx" ON "support_emails" USING btree ("conversation_id");--> statement-breakpoint
CREATE INDEX "support_emails_provider_idx" ON "support_emails" USING btree ("provider_message_id") WHERE "support_emails"."provider_message_id" is not null;--> statement-breakpoint
CREATE INDEX "support_emails_moved_idx" ON "support_emails" USING btree ("moved_at") WHERE "support_emails"."moved_at" is not null;--> statement-breakpoint
CREATE INDEX "support_submission_links_submission_idx" ON "support_submission_links" USING btree ("submission_id");--> statement-breakpoint
CREATE INDEX "support_submission_links_conversation_idx" ON "support_submission_links" USING btree ("conversation_id");--> statement-breakpoint
CREATE INDEX "support_submission_links_due_idx" ON "support_submission_links" USING btree ("next_attempt_at") WHERE "support_submission_links"."next_attempt_at" is not null;--> statement-breakpoint
CREATE INDEX "support_submission_rules_db_idx" ON "support_submission_rules" USING btree ("support_database_id");--> statement-breakpoint
CREATE INDEX "support_submission_rules_feedback_idx" ON "support_submission_rules" USING btree ("feedback_database_id");--> statement-breakpoint
CREATE INDEX "support_submission_rules_creator_idx" ON "support_submission_rules" USING btree ("created_by");--> statement-breakpoint
ALTER TABLE "support_databases" ADD CONSTRAINT "support_databases_email_database_id_email_databases_id_fk" FOREIGN KEY ("email_database_id") REFERENCES "public"."email_databases"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_databases" ADD CONSTRAINT "support_databases_email_sender_id_email_senders_id_fk" FOREIGN KEY ("email_sender_id") REFERENCES "public"."email_senders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_databases" ADD CONSTRAINT "support_databases_receiving_domain_id_email_receiving_domains_id_fk" FOREIGN KEY ("receiving_domain_id") REFERENCES "public"."email_receiving_domains"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "support_conversations_continues_idx" ON "support_conversations" USING btree ("continues") WHERE "support_conversations"."continues" is not null;--> statement-breakpoint
CREATE INDEX "support_databases_email_idx" ON "support_databases" USING btree ("email_database_id");--> statement-breakpoint
CREATE INDEX "support_databases_sender_idx" ON "support_databases" USING btree ("email_sender_id");--> statement-breakpoint
CREATE INDEX "support_databases_receiving_idx" ON "support_databases" USING btree ("receiving_domain_id");--> statement-breakpoint
CREATE INDEX "support_entries_email_message_idx" ON "support_entries" USING btree ("support_database_id","email_message_id") WHERE "support_entries"."email_message_id" is not null;--> statement-breakpoint
CREATE INDEX "support_entries_sender_idx" ON "support_entries" USING btree ("support_database_id","sender_address") WHERE "support_entries"."sender_address" is not null;--> statement-breakpoint
CREATE INDEX "support_entries_inbound_idx" ON "support_entries" USING btree ("inbound_id") WHERE "support_entries"."inbound_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "support_participants_reply_idx" ON "support_participants" USING btree ("reply_hash");