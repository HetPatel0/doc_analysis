ALTER TABLE "document" ADD COLUMN "source_kind" text;--> statement-breakpoint
ALTER TABLE "message" ADD COLUMN "citations" jsonb;