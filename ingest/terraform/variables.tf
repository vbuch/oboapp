variable "project_id" {
  description = "Google Cloud Project ID"
  type        = string
}

variable "region" {
  description = "Google Cloud region for resources"
  type        = string
  default     = "europe-west1"
}

variable "localities" {
  description = "List of locality IDs whose source jobs should be deployed (e.g. [\"bg.sofia\"]). Each ID must have a source-jobs.<locality-id>.json file, discovered automatically by crawlers.tf. Jobs for selected localities are merged into a single Cloud Run job set. All source jobs currently share var.locality as their execution context; per-job locality scoping is planned."
  type        = list(string)
  default     = ["bg.sofia"]

  validation {
    condition     = length(var.localities) == 1
    error_message = "Downstream safety check: set exactly one locality in var.localities until per-crawler locality scoping is implemented."
  }
}

variable "crawlers" {
  description = "Full manual override for the crawler map. When non-empty, bypasses the per-locality assembly entirely. Useful for one-off deployments or testing a single crawler without editing locality files."
  type = map(object({
    source      = string
    memory      = optional(string, "1Gi")
    timeout     = optional(string, "1800s")
    description = optional(string, "")
    emergent    = optional(bool, false)
  }))
  default = {}
}

variable "image_registry" {
  description = "Container image registry"
  type        = string
  default     = "gcr.io"
}

variable "image_name" {
  description = "Container image name"
  type        = string
  default     = "ingest"
}

variable "image_tag" {
  description = "Container image tag"
  type        = string
  default     = "latest"
}

variable "schedule_timezone" {
  description = "Timezone for scheduler jobs"
  type        = string
  default     = "Europe/Sofia"
}

variable "schedules" {
  description = "Cron schedules for each job (in cron format: minute hour day month weekday)"
  type = object({
    pipeline_emergent           = string
    pipeline_all                = string
    gtfs_sync                   = string
    educational_facilities_sync = optional(string, "0 4 1 * *")
    geocode_cache_report        = optional(string, "0 5 * * 1")
    heatmap_report              = optional(string, "0 4 * * 1")
    notifications_report        = optional(string, "0 3 * * 1")
    interest_coverage_report    = optional(string, "0 6 * * 1")
    billing_cost_export         = optional(string, "0 5 3 * *")
    heartbeat_check             = optional(string, "30 17 * * *")
    source_daily_counts         = optional(string, "0 23 * * *")
  })
  default = {
    pipeline_emergent           = "*/30 7-22 * * *"  # Every 30 minutes, 7:00AM–10:30PM (hours 7-22)
    pipeline_all                = "0 10,14,16 * * *" # 3x daily: 10:00, 14:00, 16:00
    gtfs_sync                   = "0 3 * * 1"        # Weekly on Monday at 3:00 AM
    educational_facilities_sync = "0 4 1 * *"        # Monthly on the 1st at 4:00 AM
    geocode_cache_report        = "0 5 * * 1"        # Weekly on Monday at 5:00 AM
    heatmap_report              = "0 4 * * 1"        # Weekly on Monday at 4:00 AM
    notifications_report        = "0 3 * * 1"        # Weekly on Monday at 3:00 AM
    interest_coverage_report    = "0 6 * * 1"        # Weekly on Monday at 6:00 AM
    billing_cost_export         = "0 5 3 * *"        # Monthly on the 3rd at 5:00 AM, allowing billing export delays
    heartbeat_check             = "30 17 * * *"      # Daily at 17:30, after the last pipeline-all run (16:00)
    source_daily_counts         = "0 23 * * *"       # Daily at 23:00 Sofia, after the last 22:30 crawl
  }
}

variable "firebase_project_id" {
  description = "Firebase project ID (can be public)"
  type        = string
}

variable "alert_email" {
  description = "Email address for pipeline failure alerts"
  type        = string
}

variable "locality" {
  description = "Locality identifier for messages (e.g., bg.sofia)"
  type        = string
  default     = "bg.sofia"
}

variable "ci_service_account_email" {
  description = "Email of the CI/CD service account that runs Terraform (needs workflows.admin to update workflow definitions)"
  type        = string
}

variable "sentry_dsn_secret_id" {
  description = "Secret Manager secret ID for the Sentry DSN. Leave empty to disable Sentry error monitoring."
  type        = string
  default     = ""
}

variable "crawler_proxy_secret_id" {
  description = "ID of the Secret Manager secret holding the proxy URL for the Mladost and Pancharevo crawlers. Leave empty for direct connections."
  type        = string
  default     = ""

  validation {
    condition     = var.crawler_proxy_secret_id == "" || can(regex("^[A-Za-z0-9_-]{1,255}$", var.crawler_proxy_secret_id))
    error_message = "Enter a Secret Manager secret ID or leave the value empty."
  }
}

variable "toplo_news_vision_model" {
  description = "Optional Gemini model override for the Toplo news slide reader. Defaults to the configured ingest model."
  type        = string
  default     = ""
}

variable "toplo_source_revisions" {
  description = "Enable estimate revisions for selected Toplo crawl jobs with a single database adapter."
  type        = bool
  default     = false
}

variable "interest_coverage_jitter_secret_id" {
  description = "Existing Secret Manager secret containing a stable random key (at least 32 bytes) for interest-map offsets. Required when the generic bucket is enabled."
  type        = string
  default     = "interest-coverage-jitter-key"
}

variable "interest_coverage_jitter_secret_version" {
  description = "Pinned numeric key version. Do not rotate routinely: repeated independent offsets weaken spatial masking."
  type        = string
  default     = "1"

  validation {
    condition     = can(regex("^[1-9][0-9]*$", var.interest_coverage_jitter_secret_version))
    error_message = "Pin a numeric secret version rather than latest."
  }
}

variable "gcs_generic_bucket" {
  description = "GCS bucket name for general-purpose file storage (air quality readings, geocode cache reports, etc.)"
  type        = string
  default     = ""

  validation {
    condition     = var.gcs_generic_bucket == "" || length(var.gcs_generic_bucket) > 3
    error_message = "gcs_generic_bucket must be empty (disabled) or a valid GCS bucket name (>3 chars)."
  }
}
variable "billing_export" {
  description = "BigQuery billing export source. Null disables the monthly billing job; a generic bucket is also required."
  type = object({
    project  = string
    dataset  = string
    table    = string
    location = optional(string, "US")
  })
  default = null

  validation {
    condition = var.billing_export == null ? true : (
      can(regex("^[a-z][a-z0-9-]+[a-z0-9]$", var.billing_export.project)) &&
      can(regex("^[A-Za-z0-9_]+$", var.billing_export.dataset)) &&
      can(regex("^[A-Za-z0-9_]+$", var.billing_export.table)) &&
      length(trimspace(var.billing_export.location)) > 0
    )
    error_message = "Billing export requires a valid project, dataset, table and nonempty location."
  }
}

variable "app_url" {
  description = "Public URL of the web app, used in notification links (e.g. https://oboapp.online)"
  type        = string
}

variable "artifact_registry_repo_id" {
  description = "Artifact Registry repository ID for the ingest Docker image"
  type        = string
  default     = "ingest"
}
