mock_provider "google" {}

variables {
  project_id               = "test-ingest-project"
  firebase_project_id      = "test-ingest-project"
  alert_email              = "alerts@example.com"
  ci_service_account_email = "ci@test-ingest-project.iam.gserviceaccount.com"
  app_url                  = "https://example.com"
}

run "sofia_instance_defaults_preserve_selected_sources_and_resources" {
  command = plan

  assert {
    condition = alltrue([
      for job in google_cloud_run_v2_job.crawlers :
      !contains(one(one(job.template).template).containers[0].env[*].name, "CRAWLER_PROXY_URL")
    ])
    error_message = "Crawlers must run without a proxy secret by default."
  }

  assert {
    condition = alltrue([
      for job in google_cloud_run_v2_job.crawlers :
      !contains(one(one(job.template).template).containers[0].env[*].name, "TOPLO_SOURCE_REVISIONS")
    ])
    error_message = "The Toplo estimate revision pilot must be off by default."
  }

  assert {
    condition = {
      for name, job in local.crawlers : name => job.source
      } == {
      rayon-oborishte        = "rayon-oborishte-bg"
      sofia                  = "sofia-bg"
      sofiyska-voda          = "sofiyska-voda"
      toplo                  = "toplo-bg"
      toplo-bg-news          = "toplo-bg-news"
      sofia-heating-bulletin = "sofia-heating-bulletin"
      sofia-heating-dashboard = "sofia-heating-dashboard"
      erm-zapad              = "erm-zapad"
      mladost                = "mladost-bg"
      studentski             = "studentski-bg"
      sredec                 = "sredec-sofia-org"
      serdika                = "serdika-egov-bg"
      slatina                = "so-slatina-org"
      lozenets               = "lozenets-sofia-bg"
      raioniskar             = "raioniskar-bg"
      rayon-pancharevo       = "rayon-pancharevo-bg"
      rayon-ilinden          = "rayon-ilinden-bg"
      triaditsa              = "triaditsa-org"
      krasna-polyana         = "krasna-polyana-org"
      vrabnitsa              = "vrabnitsa-org"
      nadezhda               = "nadezhda-org"
      inspectorat-so         = "inspectorat-so-org"
      nimh-severe-weather    = "nimh-severe-weather"
      sofia-capital-of-sport = "sofia-capital-of-sport"
      sdvr-mvr               = "sdvr-mvr-bg"
    }
    error_message = "The Sofia instance must deploy its complete selected source set with the existing job keys."
  }

  assert {
    condition = alltrue([
      for name, job in google_cloud_run_v2_job.crawlers :
      job.name == "crawl-${name}" &&
      one(one(job.template).template).timeout == "1800s" &&
      one(one(job.template).template).containers[0].args == tolist([
        "pnpm", "run", "prebuilt:crawl", "--source", local.crawlers[name].source
      ]) &&
      one(one(job.template).template).containers[0].resources[0].limits.memory == (contains(["sofiyska-voda", "toplo", "erm-zapad", "nimh-severe-weather", "toplo-bg-news", "sofia-heating-bulletin", "sofia-heating-dashboard"], name) ? "512Mi" : "1Gi")
    ])
    error_message = "The Sofia instance must retain existing Cloud Run names, source arguments, timeouts and memory limits."
  }

  assert {
    condition = toset(
      yamldecode(google_workflows_workflow.pipeline_emergent.source_contents).main.steps[0].init.assign[2].crawlers
    ) == toset(["sofiyska-voda", "toplo", "erm-zapad"])
    error_message = "The Sofia emergent workflow must contain exactly the selected emergent sources."
  }

  assert {
    condition = toset(
      yamldecode(google_workflows_workflow.pipeline_all.source_contents).main.steps[0].init.assign[2].crawlers
    ) == toset(keys(local.crawlers))
    error_message = "The regular workflow must contain the complete Sofia source selection."
  }
}

run "private_proxy_only_reaches_selected_district_crawlers" {
  command = plan

  variables {
    crawler_proxy_secret_id = "test-crawler-proxy"
  }

  assert {
    condition = alltrue(flatten([
      for job in google_cloud_run_v2_job.crawlers : [
        for env in one(one(job.template).template).containers[0].env :
        one(one(env.value_source).secret_key_ref).secret == var.crawler_proxy_secret_id &&
        one(one(env.value_source).secret_key_ref).version == "latest"
        if env.name == "CRAWLER_PROXY_URL"
      ]
    ]))
    error_message = "The proxy environment variable must reference the existing Secret Manager secret."
  }

  assert {
    condition = toset([
      for name, job in google_cloud_run_v2_job.crawlers : name
      if contains(one(one(job.template).template).containers[0].env[*].name, "CRAWLER_PROXY_URL")
    ]) == toset(["mladost", "rayon-pancharevo"])
    error_message = "Only the Mladost and Pancharevo jobs should receive the proxy."
  }
}

run "vision_model_defaults_to_unset" {
  command = plan

  assert {
    condition = alltrue([
      for job in concat(values(google_cloud_run_v2_job.crawlers), [google_cloud_run_v2_job.pipeline_all, google_cloud_run_v2_job.pipeline_emergent]) :
      !contains(one(one(job.template).template).containers[0].env[*].name, "TOPLO_NEWS_VISION_MODEL")
    ])
    error_message = "Use the ingest model by default for the individual crawlers and manual pipelines."
  }
}

run "vision_model_reaches_toplo_news_and_manual_all_pipeline" {
  command = plan

  variables {
    toplo_news_vision_model = "test-vision-model"
  }

  assert {
    condition = flatten([
      for name, job in google_cloud_run_v2_job.crawlers : [
        for env in one(one(job.template).template).containers[0].env :
        "${name}=${env.value}" if env.name == "TOPLO_NEWS_VISION_MODEL"
      ]
    ]) == ["toplo-bg-news=test-vision-model"]
    error_message = "Among individual crawler jobs, only Toplo news should receive the configured vision model."
  }

  assert {
    condition = [
      for env in one(one(google_cloud_run_v2_job.pipeline_all.template).template).containers[0].env :
      env.value if env.name == "TOPLO_NEWS_VISION_MODEL"
    ] == ["test-vision-model"]
    error_message = "The manual pipeline-all job must use the configured Toplo news vision model."
  }

  assert {
    condition     = !contains(one(one(google_cloud_run_v2_job.pipeline_emergent.template).template).containers[0].env[*].name, "TOPLO_NEWS_VISION_MODEL")
    error_message = "The emergent pipeline does not run Toplo news and must not receive the override."
  }
}

run "estimate_revision_pilot_only_enables_toplo" {
  command = plan

  variables {
    toplo_source_revisions = true
  }

  assert {
    condition = tolist(flatten([
      for name, job in google_cloud_run_v2_job.crawlers : [
        for env in one(one(job.template).template).containers[0].env :
        "${name}=${env.value}" if env.name == "TOPLO_SOURCE_REVISIONS"
      ]
    ])) == tolist(["toplo=true"])
    error_message = "Only the selected Toplo crawl job should receive TOPLO_SOURCE_REVISIONS=true."
  }
}

run "full_sofia_example_preserves_deployed_identities_and_resources" {
  command = plan

  variables {
    crawlers = jsondecode(file("examples/source-jobs.bg.sofia.json"))
  }

  assert {
    condition = {
      for name, job in local.crawlers : name => job.source
      } == {
      rayon-oborishte        = "rayon-oborishte-bg"
      sofia                  = "sofia-bg"
      sofiyska-voda          = "sofiyska-voda"
      toplo                  = "toplo-bg"
      toplo-bg-news          = "toplo-bg-news"
      sofia-heating-bulletin = "sofia-heating-bulletin"
      sofia-heating-dashboard = "sofia-heating-dashboard"
      erm-zapad              = "erm-zapad"
      mladost                = "mladost-bg"
      studentski             = "studentski-bg"
      sredec                 = "sredec-sofia-org"
      serdika                = "serdika-egov-bg"
      slatina                = "so-slatina-org"
      lozenets               = "lozenets-sofia-bg"
      raioniskar             = "raioniskar-bg"
      rayon-pancharevo       = "rayon-pancharevo-bg"
      rayon-ilinden          = "rayon-ilinden-bg"
      triaditsa              = "triaditsa-org"
      krasna-polyana         = "krasna-polyana-org"
      vrabnitsa              = "vrabnitsa-org"
      nadezhda               = "nadezhda-org"
      inspectorat-so         = "inspectorat-so-org"
      nimh-severe-weather    = "nimh-severe-weather"
      sensor-community       = "sensor-community"
      sofia-capital-of-sport = "sofia-capital-of-sport"
      sdvr-mvr               = "sdvr-mvr-bg"
    }
    error_message = "Loading source job JSON must retain every deployed job key and historical source ID."
  }

  assert {
    condition = alltrue([
      for name, job in google_cloud_run_v2_job.crawlers :
      job.name == "crawl-${name}" &&
      one(one(job.template).template).timeout == (name == "sensor-community" ? "600s" : "1800s") &&
      one(one(job.template).template).containers[0].args == tolist([
        "pnpm", "run", "prebuilt:crawl", "--source", local.crawlers[name].source
      ]) &&
      one(one(job.template).template).containers[0].resources[0].limits.memory == (
        contains(["sofiyska-voda", "toplo", "erm-zapad", "nimh-severe-weather", "toplo-bg-news", "sofia-heating-bulletin", "sofia-heating-dashboard", "sensor-community"], name) ? "512Mi" : "1Gi"
      )
    ])
    error_message = "Source job JSON must keep existing Cloud Run names, source arguments, timeouts and memory limits."
  }

  assert {
    condition = toset(
      yamldecode(google_workflows_workflow.pipeline_emergent.source_contents).main.steps[0].init.assign[2].crawlers
    ) == toset(["sofiyska-voda", "toplo", "erm-zapad", "sensor-community"])
    error_message = "Only explicitly emergent sources belong in the 30-minute workflow; omitted flags must remain false."
  }

  assert {
    condition = toset(
      yamldecode(google_workflows_workflow.pipeline_all.source_contents).main.steps[0].init.assign[2].crawlers
    ) == toset(keys(local.crawlers))
    error_message = "The regular workflow must retain the complete selected source job set."
  }
}

run "manual_override_keeps_its_own_jobs_and_defaults" {
  command = plan

  variables {
    localities = ["bg.test"]
    crawlers = {
      custom = {
        source = "custom-source"
      }
    }
  }

  assert {
    condition = keys(google_cloud_run_v2_job.crawlers) == ["custom"] && (
      google_cloud_run_v2_job.crawlers["custom"].name == "crawl-custom"
    )
    error_message = "A manual crawler override must fully replace locality job data, including for an unregistered locality."
  }

  assert {
    condition = (
      one(one(google_cloud_run_v2_job.crawlers["custom"].template).template).timeout == "1800s" &&
      one(one(google_cloud_run_v2_job.crawlers["custom"].template).template).containers[0].resources[0].limits.memory == "1Gi" &&
      !local.crawlers["custom"].emergent
    )
    error_message = "Manual overrides must retain the default timeout, memory and regular schedule when fields are omitted."
  }
}

run "missing_locality_data_is_reported" {
  command = plan

  variables {
    localities = ["bg.missing"]
  }

  expect_failures = [check.localities_supported]
}
