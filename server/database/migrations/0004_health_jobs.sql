CREATE TABLE "advisories" (
	"id" text PRIMARY KEY NOT NULL,
	"aliases" text[] NOT NULL,
	"summary" text,
	"cvss_vector" text,
	"cvss_score" double precision,
	"advisory_url" text NOT NULL,
	"published_at" timestamp with time zone,
	"modified_at" timestamp with time zone,
	"source" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "component_advisories" (
	"component_id" uuid NOT NULL,
	"advisory_id" text NOT NULL,
	"observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "component_advisories_component_id_advisory_id_pk" PRIMARY KEY("component_id","advisory_id")
);
--> statement-breakpoint
CREATE TABLE "health_snapshots" (
	"component_id" uuid PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"eol_status" text,
	"eol_date" text,
	"eol_source" text,
	"eol_refreshed_at" timestamp with time zone,
	"maintenance_status" text,
	"maintenance_confidence" text,
	"update_type" text,
	"age_in_days" integer,
	"is_deprecated" boolean,
	"advisory_count" integer,
	"maintenance_source" text,
	"maintenance_refreshed_at" timestamp with time zone,
	"vulnerability_total" integer,
	"vulnerability_critical" integer,
	"vulnerability_high" integer,
	"vulnerability_medium" integer,
	"vulnerability_low" integer,
	"vulnerability_source" text,
	"vulnerability_refreshed_at" timestamp with time zone,
	"security_score" double precision,
	"security_score_source" text,
	"security_score_refreshed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "health_refresh_job_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job_id" uuid NOT NULL,
	"component_purl" text NOT NULL,
	"component_name" text NOT NULL,
	"component_version" text NOT NULL,
	"package_manager" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"failed_sources" text[] DEFAULT '{}' NOT NULL,
	"failed_fields" text[] DEFAULT '{}' NOT NULL,
	"error_summary" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "health_refresh_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"trigger" text NOT NULL,
	"system_name" text,
	"total_items" integer DEFAULT 0 NOT NULL,
	"completed_items" integer DEFAULT 0 NOT NULL,
	"failed_items" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"error" text,
	"correlation_id" text
);
--> statement-breakpoint
CREATE TABLE "import_job_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job_id" uuid NOT NULL,
	"repository_full_name" text NOT NULL,
	"repository_url" text NOT NULL,
	"owner_team" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"message" text,
	"system_name" text,
	"manifests_found" integer DEFAULT 0 NOT NULL,
	"components_added" integer DEFAULT 0 NOT NULL,
	"components_updated" integer DEFAULT 0 NOT NULL,
	"relationships_created" integer DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "import_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"type" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"requested_by" text NOT NULL,
	"organization" text NOT NULL,
	"filters" jsonb NOT NULL,
	"dry_run" boolean NOT NULL,
	"total" integer DEFAULT 0 NOT NULL,
	"completed" integer DEFAULT 0 NOT NULL,
	"failed" integer DEFAULT 0 NOT NULL,
	"skipped" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"error" text
);
--> statement-breakpoint
ALTER TABLE "component_advisories" ADD CONSTRAINT "component_advisories_component_id_components_id_fk" FOREIGN KEY ("component_id") REFERENCES "public"."components"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "component_advisories" ADD CONSTRAINT "component_advisories_advisory_id_advisories_id_fk" FOREIGN KEY ("advisory_id") REFERENCES "public"."advisories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "health_snapshots" ADD CONSTRAINT "health_snapshots_component_id_components_id_fk" FOREIGN KEY ("component_id") REFERENCES "public"."components"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "health_refresh_job_items" ADD CONSTRAINT "health_refresh_job_items_job_id_health_refresh_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."health_refresh_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "import_job_items" ADD CONSTRAINT "import_job_items_job_id_import_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."import_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "component_advisories_advisory_id_idx" ON "component_advisories" USING btree ("advisory_id");--> statement-breakpoint
CREATE INDEX "health_snapshots_eol_status_idx" ON "health_snapshots" USING btree ("eol_status");--> statement-breakpoint
CREATE INDEX "health_refresh_job_items_job_id_idx" ON "health_refresh_job_items" USING btree ("job_id","status");--> statement-breakpoint
CREATE INDEX "health_refresh_job_items_failed_idx" ON "health_refresh_job_items" USING btree ("finished_at") WHERE status = 'failed';--> statement-breakpoint
CREATE INDEX "health_refresh_jobs_created_at_idx" ON "health_refresh_jobs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "import_job_items_job_id_idx" ON "import_job_items" USING btree ("job_id","repository_full_name");--> statement-breakpoint
CREATE INDEX "import_jobs_created_at_idx" ON "import_jobs" USING btree ("created_at");