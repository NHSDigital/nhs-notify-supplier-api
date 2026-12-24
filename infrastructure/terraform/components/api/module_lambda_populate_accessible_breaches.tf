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

  iam_policy_document = {
    body = data.aws_iam_policy_document.populate_accessible_breaches_lambda[0].json
  }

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
    ALARM_NAME_PREFIX          = "${local.csi}-accessible-breaches-"
    LOG_REFERENCE              = "POP_ACC_BCH"
  }
}

data "aws_iam_policy_document" "populate_accessible_breaches_lambda" {
  count = local.eventpub_parquet_enabled ? 1 : 0

  statement {
    sid    = "KMSPermissions"
    effect = "Allow"

    actions = [
      "kms:Decrypt",
      "kms:GenerateDataKey",
    ]

    resources = [module.kms.key_arn]
  }

  statement {
    sid       = "DescribeAccessibleAlarms"
    effect    = "Allow"
    actions   = ["cloudwatch:DescribeAlarms"]
    resources = ["*"]
  }

  statement {
    sid       = "CreateAccessibleAlarms"
    effect    = "Allow"
    actions   = ["cloudwatch:PutMetricAlarm"]
    resources = ["arn:aws:cloudwatch:${var.region}:${var.aws_account_id}:alarm:${local.csi}-accessible-breaches-*"]
  }

  statement {
    sid    = "AllowAthenaQueryExecution"
    effect = "Allow"

    actions = [
      "athena:GetQueryExecution",
      "athena:GetQueryResults",
      "athena:StartQueryExecution",
    ]

    resources = [aws_athena_workgroup.reporting.arn]
  }

  statement {
    sid    = "AllowGlueCatalogRead"
    effect = "Allow"

    actions = [
      "glue:GetDatabase",
      "glue:GetPartitions",
      "glue:GetTable",
    ]

    resources = [
      "arn:aws:glue:${var.region}:${var.aws_account_id}:catalog",
      "arn:aws:glue:${var.region}:${var.aws_account_id}:database/${aws_glue_catalog_database.supplier.name}",
      aws_glue_catalog_table.eventpub_parquet[0].arn,
      aws_glue_catalog_table.supplier_config_cache["letter-variant"].arn,
      aws_glue_catalog_table.supplier_config_cache["supplier"].arn,
      "arn:aws:glue:${var.region}:${var.aws_account_id}:table/${aws_glue_catalog_database.supplier.name}/${replace(local.eventsub_event_cache_bucket_name, "-", "_")}",
    ]
  }

  statement {
    sid    = "AllowListDataBuckets"
    effect = "Allow"

    actions = [
      "s3:GetBucketLocation",
      "s3:ListBucket",
    ]

    resources = [
      module.s3bucket_reporting.arn,
      "arn:aws:s3:::${local.eventsub_event_cache_bucket_name}",
    ]
  }

  statement {
    sid    = "AllowReadQueryData"
    effect = "Allow"

    actions = ["s3:GetObject"]
    resources = [
      "${module.s3bucket_reporting.arn}/parquet/*",
      "${module.s3bucket_reporting.arn}/supplier_config_cache/*",
      "arn:aws:s3:::${local.eventsub_event_cache_bucket_name}/*",
    ]
  }

  statement {
    sid    = "AllowAthenaOutput"
    effect = "Allow"

    actions = [
      "s3:AbortMultipartUpload",
      "s3:GetObject",
      "s3:PutObject",
    ]

    resources = ["${module.s3bucket_reporting.arn}/athena-output/*"]
  }
}
