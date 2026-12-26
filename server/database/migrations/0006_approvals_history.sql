CREATE TABLE "approvals_history" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"team_name" text NOT NULL,
	"technology_name" text NOT NULL,
	"time" text,
	"environment" text,
	"notes" text,
	"migration_target" text,
	"approved_by" text,
	"approved_at" timestamp with time zone,
	"deprecated_at" timestamp with time zone,
	"eol_date" timestamp with time zone,
	"migrated_at" timestamp with time zone
);
