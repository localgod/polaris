CREATE TABLE "policy_exceptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"policy_id" uuid NOT NULL,
	"time" text NOT NULL,
	"reason" text NOT NULL,
	"approver" text NOT NULL,
	"scope" text NOT NULL,
	"scope_name" text NOT NULL,
	"environment" text,
	"effective_date" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by" text
);
--> statement-breakpoint
CREATE TABLE "policy_review_queue" (
	"id" text PRIMARY KEY NOT NULL,
	"technology_name" text NOT NULL,
	"technology_id" uuid,
	"conflicting_values" text[] NOT NULL,
	"reviewed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "technology_policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"technology_id" uuid NOT NULL,
	"time" text NOT NULL,
	"rationale" text,
	"migration_target" text,
	"status" text NOT NULL,
	"effective_date" timestamp with time zone,
	"expiry_date" timestamp with time zone,
	"created_by" text NOT NULL,
	"created_by_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "version_constraint_teams" (
	"constraint_id" uuid NOT NULL,
	"team_id" uuid NOT NULL,
	CONSTRAINT "version_constraint_teams_constraint_id_team_id_pk" PRIMARY KEY("constraint_id","team_id")
);
--> statement-breakpoint
CREATE TABLE "version_constraint_technologies" (
	"constraint_id" uuid NOT NULL,
	"technology_id" uuid NOT NULL,
	CONSTRAINT "version_constraint_technologies_constraint_id_technology_id_pk" PRIMARY KEY("constraint_id","technology_id")
);
--> statement-breakpoint
CREATE TABLE "version_constraints" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"severity" text NOT NULL,
	"scope" text NOT NULL,
	"subject_team" text,
	"version_range" text,
	"status" text NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone DEFAULT now(),
	"status_changed_at" timestamp with time zone,
	"status_change_reason" text,
	CONSTRAINT "version_constraints_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "violations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"type" text NOT NULL,
	"natural_key" text NOT NULL,
	"system_name" text,
	"component_purl" text,
	"license_id" text,
	"constraint_name" text,
	"team_name" text,
	"technology_name" text,
	"status" text DEFAULT 'open' NOT NULL,
	"first_detected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "violations_type_natural_key_unique" UNIQUE("type","natural_key")
);
--> statement-breakpoint
CREATE TABLE "waivers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"violation_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by" text
);
--> statement-breakpoint
ALTER TABLE "policy_exceptions" ADD CONSTRAINT "policy_exceptions_policy_id_technology_policies_id_fk" FOREIGN KEY ("policy_id") REFERENCES "public"."technology_policies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_review_queue" ADD CONSTRAINT "policy_review_queue_technology_id_technologies_id_fk" FOREIGN KEY ("technology_id") REFERENCES "public"."technologies"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "technology_policies" ADD CONSTRAINT "technology_policies_technology_id_technologies_id_fk" FOREIGN KEY ("technology_id") REFERENCES "public"."technologies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "version_constraint_teams" ADD CONSTRAINT "version_constraint_teams_constraint_id_version_constraints_id_fk" FOREIGN KEY ("constraint_id") REFERENCES "public"."version_constraints"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "version_constraint_teams" ADD CONSTRAINT "version_constraint_teams_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "version_constraint_technologies" ADD CONSTRAINT "version_constraint_technologies_constraint_id_version_constraints_id_fk" FOREIGN KEY ("constraint_id") REFERENCES "public"."version_constraints"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "version_constraint_technologies" ADD CONSTRAINT "version_constraint_technologies_technology_id_technologies_id_fk" FOREIGN KEY ("technology_id") REFERENCES "public"."technologies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "waivers" ADD CONSTRAINT "waivers_violation_id_violations_id_fk" FOREIGN KEY ("violation_id") REFERENCES "public"."violations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "policy_exceptions_policy_id_idx" ON "policy_exceptions" USING btree ("policy_id","scope","scope_name");--> statement-breakpoint
CREATE INDEX "technology_policies_technology_id_idx" ON "technology_policies" USING btree ("technology_id");--> statement-breakpoint
CREATE UNIQUE INDEX "technology_policies_one_active" ON "technology_policies" USING btree ("technology_id") WHERE status = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "technology_policies_one_draft" ON "technology_policies" USING btree ("technology_id") WHERE status = 'draft';--> statement-breakpoint
CREATE INDEX "version_constraint_teams_team_id_idx" ON "version_constraint_teams" USING btree ("team_id");--> statement-breakpoint
CREATE INDEX "version_constraint_technologies_technology_id_idx" ON "version_constraint_technologies" USING btree ("technology_id");--> statement-breakpoint
CREATE INDEX "violations_status_idx" ON "violations" USING btree ("type","status","last_seen_at");--> statement-breakpoint
CREATE INDEX "waivers_violation_id_idx" ON "waivers" USING btree ("violation_id");