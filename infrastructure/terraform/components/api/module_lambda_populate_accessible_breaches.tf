module "populate_accessible_breaches" {
  count  = local.eventpub_parquet_enabled ? 1 : 0
  source = "https://github.com/NHSDigital/nhs-notify-shared-modules/releases/download/6.0.5/terraform-lambda.zip"

  function_name = "populate_accessible_breaches"
  description   = "Populates accessible breaches for the letter SLA breaches state machine"

  aws_account_id = var.aws_account_id
  component      = var.component
  environment    = var.environment
  project        = var.project
  region         = var.region
  group          = var.group

  log_retention_in_days = var.log_retention_in_days
  kms_key_arn           = module.kms.key_arn

  function_s3_bucket      = local.acct.s3_buckets["lambda_function_artefacts"]["id"]
  function_code_base_path = local.aws_lambda_functions_dir_path
  function_code_dir       = "letter-sla-breaches/populate-accessible-breaches/dist"
  function_include_common = true
  handler_function_name   = "populateAccessibleBreachesHandler"
  runtime                 = "nodejs22.x"
  memory                  = 128
  timeout                 = 300
  log_level               = var.log_level

  force_lambda_code_deploy = var.force_lambda_code_deploy
  enable_lambda_insights   = false

  log_destination_arn       = local.destination_arn
  odin_log_destination_arn  = local.odin_destination_arn
  log_subscription_role_arn = local.acct.log_subscription_role_arn

  lambda_env_vars = {
    ATHENA_WORKGROUP           = aws_athena_workgroup.reporting.name
    ATHENA_DATABASE            = aws_glue_catalog_database.supplier.name
    EVENT_CACHE_TABLE_NAME     = aws_glue_catalog_table.eventpub_parquet[0].name
    SUBSCRIPTION_TABLE_NAME    = replace(local.eventsub_event_cache_bucket_name, "-", "_")
    LETTER_VARIANTS_TABLE_NAME = aws_glue_catalog_table.supplier_config_cache["letter-variant"].name
    SUPPLIER_TABLE_NAME        = aws_glue_catalog_table.supplier_config_cache["supplier"].name
    ACCESSIBLE_SLA_DAYS        = "7"
    LOG_REFERENCE              = "POP_ACC_BCH"
  }
}
