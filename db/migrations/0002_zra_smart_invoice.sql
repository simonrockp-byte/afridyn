CREATE TABLE "zra_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"seq" integer NOT NULL,
	"item_cd" text NOT NULL,
	"item_nm" text NOT NULL,
	"item_cls_cd" text NOT NULL,
	"item_ty_cd" text NOT NULL,
	"qty_unit_cd" text NOT NULL,
	"pkg_unit_cd" text NOT NULL,
	"tax_category" text NOT NULL,
	"registered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "zra_items_key_unique" UNIQUE("key"),
	CONSTRAINT "zra_items_seq_unique" UNIQUE("seq"),
	CONSTRAINT "zra_items_item_cd_unique" UNIQUE("item_cd")
);
--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "zra_status" text;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "zra_rcpt_no" integer;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "zra_sdc_id" text;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "zra_mrc_no" text;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "zra_intrl_data" text;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "zra_rcpt_sign" text;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "zra_qr_url" text;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "zra_rcpt_date" text;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "zra_error" text;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "zra_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "zra_submitted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "zra_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "zra_vsdc_url" text;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "zra_branch_id" text DEFAULT '000' NOT NULL;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "zra_item_class_code" text;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "zra_item_type" text DEFAULT '3' NOT NULL;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "zra_qty_unit_code" text DEFAULT 'U' NOT NULL;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "zra_pkg_unit_code" text DEFAULT 'NT' NOT NULL;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "zra_device" jsonb;