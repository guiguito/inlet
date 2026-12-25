CREATE TABLE "support_crash_links" (
	"conversation_id" text NOT NULL,
	"support_database_id" text NOT NULL,
	"crash_database_id" text NOT NULL,
	"crash_group_id" text NOT NULL,
	"linked_by" text,
	"woken_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "support_crash_links_conversation_id_crash_group_id_pk" PRIMARY KEY("conversation_id","crash_group_id")
);
--> statement-breakpoint
DROP INDEX "support_conversations_to_answer_idx";--> statement-breakpoint
DROP INDEX "support_conversations_snoozed_idx";--> statement-breakpoint
ALTER TABLE "support_conversations" ADD COLUMN "snoozed_group" text;--> statement-breakpoint
ALTER TABLE "support_participants" ADD COLUMN "session_ids" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
UPDATE "support_participants" SET "session_ids" = ARRAY["session_id"] WHERE "session_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "support_crash_links" ADD CONSTRAINT "support_crash_links_conversation_id_support_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."support_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_crash_links" ADD CONSTRAINT "support_crash_links_support_database_id_support_databases_id_fk" FOREIGN KEY ("support_database_id") REFERENCES "public"."support_databases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_crash_links" ADD CONSTRAINT "support_crash_links_linked_by_users_id_fk" FOREIGN KEY ("linked_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "support_crash_links_group_idx" ON "support_crash_links" USING btree ("crash_group_id","support_database_id");--> statement-breakpoint
CREATE INDEX "support_crash_links_woken_idx" ON "support_crash_links" USING btree ("crash_group_id") WHERE "support_crash_links"."woken_at" is not null;--> statement-breakpoint
CREATE INDEX "support_conversations_snoozed_group_idx" ON "support_conversations" USING btree ("snoozed_group") WHERE "support_conversations"."snoozed_group" is not null;--> statement-breakpoint
CREATE INDEX "support_participants_sessions_idx" ON "support_participants" USING gin ("session_ids") WITH (fastupdate=false);--> statement-breakpoint
CREATE INDEX "support_conversations_to_answer_idx" ON "support_conversations" USING btree ("support_database_id","awaiting_since","id") WHERE "support_conversations"."state" in ('new', 'open') and "support_conversations"."filtered_reason" is null and "support_conversations"."snoozed_until" is null and not "support_conversations"."snoozed_until_reply" and "support_conversations"."snoozed_group" is null;--> statement-breakpoint
CREATE INDEX "support_conversations_snoozed_idx" ON "support_conversations" USING btree ("support_database_id","snoozed_until","id") WHERE "support_conversations"."snoozed_until" is not null or "support_conversations"."snoozed_until_reply" or "support_conversations"."snoozed_group" is not null;