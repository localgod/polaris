CREATE TABLE "component_dependencies" (
	"component_id" uuid NOT NULL,
	"depends_on_id" uuid NOT NULL,
	"added_at" timestamp with time zone DEFAULT now(),
	"last_seen_at" timestamp with time zone,
	CONSTRAINT "component_dependencies_component_id_depends_on_id_pk" PRIMARY KEY("component_id","depends_on_id")
);
--> statement-breakpoint
CREATE TABLE "component_external_references" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"component_id" uuid NOT NULL,
	"type" text NOT NULL,
	"url" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "component_hashes" (
	"component_id" uuid NOT NULL,
	"algorithm" text NOT NULL,
	"value" text NOT NULL,
	CONSTRAINT "component_hashes_component_id_algorithm_value_pk" PRIMARY KEY("component_id","algorithm","value")
);
--> statement-breakpoint
CREATE TABLE "component_licenses" (
	"component_id" uuid NOT NULL,
	"license_id" text NOT NULL,
	CONSTRAINT "component_licenses_component_id_license_id_pk" PRIMARY KEY("component_id","license_id")
);
--> statement-breakpoint
CREATE TABLE "components" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"purl" text,
	"name" text NOT NULL,
	"version" text NOT NULL,
	"package_manager" text,
	"group" text,
	"type" text,
	"cpe" text,
	"bom_ref" text,
	"copyright" text,
	"supplier" text,
	"author" text,
	"publisher" text,
	"homepage" text,
	"description" text,
	"technology_id" uuid,
	"link_dismissed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone,
	CONSTRAINT "components_purl_unique" UNIQUE("purl")
);
--> statement-breakpoint
CREATE TABLE "licenses" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text,
	"spdx_id" text,
	"url" text,
	"text" text,
	"expression" text,
	"category" text,
	"osi_approved" boolean,
	"deprecated" boolean,
	"allowed" boolean,
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "repositories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"url" text NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone DEFAULT now(),
	"last_sbom_scan_at" timestamp with time zone,
	CONSTRAINT "repositories_url_unique" UNIQUE("url")
);
--> statement-breakpoint
CREATE TABLE "system_components" (
	"system_id" uuid NOT NULL,
	"component_id" uuid NOT NULL,
	"scope" text,
	"is_direct" boolean DEFAULT false NOT NULL,
	"added_at" timestamp with time zone DEFAULT now(),
	"last_seen_at" timestamp with time zone,
	CONSTRAINT "system_components_system_id_component_id_pk" PRIMARY KEY("system_id","component_id")
);
--> statement-breakpoint
CREATE TABLE "system_repositories" (
	"system_id" uuid NOT NULL,
	"repository_id" uuid NOT NULL,
	"added_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "system_repositories_system_id_repository_id_pk" PRIMARY KEY("system_id","repository_id")
);
--> statement-breakpoint
CREATE TABLE "team_technology_usage" (
	"team_id" uuid NOT NULL,
	"technology_id" uuid NOT NULL,
	"system_count" integer NOT NULL,
	"first_used" timestamp with time zone DEFAULT now() NOT NULL,
	"last_verified" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "team_technology_usage_team_id_technology_id_pk" PRIMARY KEY("team_id","technology_id")
);
--> statement-breakpoint
ALTER TABLE "component_dependencies" ADD CONSTRAINT "component_dependencies_component_id_components_id_fk" FOREIGN KEY ("component_id") REFERENCES "public"."components"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "component_dependencies" ADD CONSTRAINT "component_dependencies_depends_on_id_components_id_fk" FOREIGN KEY ("depends_on_id") REFERENCES "public"."components"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "component_external_references" ADD CONSTRAINT "component_external_references_component_id_components_id_fk" FOREIGN KEY ("component_id") REFERENCES "public"."components"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "component_hashes" ADD CONSTRAINT "component_hashes_component_id_components_id_fk" FOREIGN KEY ("component_id") REFERENCES "public"."components"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "component_licenses" ADD CONSTRAINT "component_licenses_component_id_components_id_fk" FOREIGN KEY ("component_id") REFERENCES "public"."components"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "component_licenses" ADD CONSTRAINT "component_licenses_license_id_licenses_id_fk" FOREIGN KEY ("license_id") REFERENCES "public"."licenses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "components" ADD CONSTRAINT "components_technology_id_technologies_id_fk" FOREIGN KEY ("technology_id") REFERENCES "public"."technologies"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "system_components" ADD CONSTRAINT "system_components_system_id_systems_id_fk" FOREIGN KEY ("system_id") REFERENCES "public"."systems"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "system_components" ADD CONSTRAINT "system_components_component_id_components_id_fk" FOREIGN KEY ("component_id") REFERENCES "public"."components"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "system_repositories" ADD CONSTRAINT "system_repositories_system_id_systems_id_fk" FOREIGN KEY ("system_id") REFERENCES "public"."systems"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "system_repositories" ADD CONSTRAINT "system_repositories_repository_id_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repositories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_technology_usage" ADD CONSTRAINT "team_technology_usage_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_technology_usage" ADD CONSTRAINT "team_technology_usage_technology_id_technologies_id_fk" FOREIGN KEY ("technology_id") REFERENCES "public"."technologies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "component_dependencies_depends_on_id_idx" ON "component_dependencies" USING btree ("depends_on_id");--> statement-breakpoint
CREATE INDEX "component_external_references_component_id_idx" ON "component_external_references" USING btree ("component_id");--> statement-breakpoint
CREATE INDEX "component_licenses_license_id_idx" ON "component_licenses" USING btree ("license_id");--> statement-breakpoint
CREATE INDEX "components_name_idx" ON "components" USING btree ("name","group","package_manager");--> statement-breakpoint
CREATE INDEX "components_technology_id_idx" ON "components" USING btree ("technology_id");--> statement-breakpoint
CREATE INDEX "system_components_component_id_idx" ON "system_components" USING btree ("component_id");--> statement-breakpoint
CREATE INDEX "system_repositories_repository_id_idx" ON "system_repositories" USING btree ("repository_id");--> statement-breakpoint
CREATE INDEX "team_technology_usage_technology_id_idx" ON "team_technology_usage" USING btree ("technology_id");