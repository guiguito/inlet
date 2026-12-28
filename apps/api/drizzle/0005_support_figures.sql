ALTER TYPE "public"."inlet_delivery_kind" ADD VALUE 'support_late';--> statement-breakpoint
ALTER TYPE "public"."inlet_delivery_kind" ADD VALUE 'support_webhook_disabled';--> statement-breakpoint
CREATE TABLE "support_measures" (
	"conversation_id" text,
	"support_database_id" text NOT NULL,
	"opened_at" timestamp with time zone NOT NULL,
	"solved_at" timestamp with time zone[] DEFAULT '{}' NOT NULL,
	"reopened_at" timestamp with time zone[] DEFAULT '{}' NOT NULL,
	"first_reply_seconds" integer,
	"solution_seconds" integer,
	"by_team" boolean NOT NULL,
	"channel" "inlet_support_channel" NOT NULL,
	"tag_ids" text[] DEFAULT '{}' NOT NULL,
	"app_version" text,
	"assignee_id" text,
	"rated_yes_at" timestamp with time zone[] DEFAULT '{}' NOT NULL,
	"rated_no_at" timestamp with time zone[] DEFAULT '{}' NOT NULL,
	"measured_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "support_ratings" (
	"conversation_id" text NOT NULL,
	"solution" timestamp with time zone NOT NULL,
	"answer" text NOT NULL,
	"comment" text,
	"by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "support_ratings_conversation_id_solution_pk" PRIMARY KEY("conversation_id","solution"),
	CONSTRAINT "support_ratings_answer" CHECK ("support_ratings"."answer" in ('yes', 'no') and "support_ratings"."by" in ('app', 'email'))
);
--> statement-breakpoint
CREATE TABLE "support_webhook_deliveries" (
	"id" text PRIMARY KEY NOT NULL,
	"endpoint_id" text NOT NULL,
	"event" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"data" jsonb NOT NULL,
	"conversation_id" text,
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
CREATE TABLE "support_webhook_endpoints" (
	"id" text PRIMARY KEY NOT NULL,
	"support_database_id" text NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"events" text[] NOT NULL,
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
ALTER TABLE "support_conversations" ADD COLUMN "late_told_for" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "support_databases" ADD COLUMN "reply_target_hours" integer;--> statement-breakpoint
ALTER TABLE "support_databases" ADD COLUMN "ratings" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "support_emails" ADD COLUMN "asks" jsonb;--> statement-breakpoint
ALTER TABLE "support_measures" ADD CONSTRAINT "support_measures_conversation_id_support_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."support_conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_measures" ADD CONSTRAINT "support_measures_support_database_id_support_databases_id_fk" FOREIGN KEY ("support_database_id") REFERENCES "public"."support_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_ratings" ADD CONSTRAINT "support_ratings_conversation_id_support_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."support_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_webhook_endpoints" ADD CONSTRAINT "support_webhook_endpoints_support_database_id_support_databases_id_fk" FOREIGN KEY ("support_database_id") REFERENCES "public"."support_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "support_measures_conversation_idx" ON "support_measures" USING btree ("conversation_id");--> statement-breakpoint
CREATE INDEX "support_measures_db_idx" ON "support_measures" USING btree ("support_database_id","opened_at");--> statement-breakpoint
CREATE INDEX "support_webhook_deliveries_due_idx" ON "support_webhook_deliveries" USING btree ("endpoint_id","next_attempt_at") WHERE "support_webhook_deliveries"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "support_webhook_deliveries_endpoint_idx" ON "support_webhook_deliveries" USING btree ("endpoint_id","created_at");--> statement-breakpoint
CREATE INDEX "support_webhook_deliveries_failed_idx" ON "support_webhook_deliveries" USING btree ("endpoint_id","created_at") WHERE "support_webhook_deliveries"."status" = 'failed';--> statement-breakpoint
CREATE INDEX "support_webhook_deliveries_address_idx" ON "support_webhook_deliveries" USING hash ("address_hash") WHERE "support_webhook_deliveries"."address_hash" is not null;--> statement-breakpoint
CREATE INDEX "support_webhook_deliveries_conversation_idx" ON "support_webhook_deliveries" USING btree ("conversation_id") WHERE "support_webhook_deliveries"."conversation_id" is not null;--> statement-breakpoint
CREATE INDEX "support_webhook_endpoints_db_idx" ON "support_webhook_endpoints" USING btree ("support_database_id");--> statement-breakpoint
CREATE INDEX "support_conversations_updated_idx" ON "support_conversations" USING btree ("updated_at");