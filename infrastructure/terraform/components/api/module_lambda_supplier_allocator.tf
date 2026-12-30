module "supplier_allocator" {
  source = "https://github.com/NHSDigital/nhs-notify-shared-modules/releases/download/6.0.5/terraform-lambda.zip"

  function_name = "supplier-allocator"
  description   = "Allocate a letter to a supplier"

  aws_account_id = var.aws_account_id
  component      = var.component
  environment    = var.environment
  project        = var.project
  region         = var.region
  group          = var.group

  log_retention_in_days = var.log_retention_in_days
  kms_key_arn           = module.kms.key_arn

  iam_policy_document = {
    body = data.aws_iam_policy_document.supplier_allocator_lambda.json
  }

  function_s3_bucket      = local.acct.s3_buckets["lambda_function_artefacts"]["id"]
  function_code_base_path = local.aws_lambda_functions_dir_path
  function_code_dir       = "supplier-allocator/dist"
  function_include_common = true
  handler_function_name   = "supplierAllocatorHandler"
  runtime                 = local.nodejs_lambda_runtime
  memory                  = 512
  timeout                 = 29
  log_level               = var.log_level

  force_lambda_code_deploy = var.force_lambda_code_deploy
  enable_lambda_insights   = false

  log_destination_arn       = local.destination_arn
  odin_log_destination_arn  = local.odin_destination_arn
  log_subscription_role_arn = local.acct.log_subscription_role_arn

  lambda_env_vars = merge(local.common_lambda_env_vars, {
    UPSERT_LETTERS_QUEUE_URL   = module.sqs_letter_updates.sqs_queue_url,
    SUPPLIER_ALLOCATOR_DLQ_URL = module.sqs_supplier_allocator.sqs_dlq_url,
    IDEMPOTENCY_TABLE_NAME     = aws_dynamodb_table.idempotency.name
    LOG_REFERENCE              = "SUP_ALLOC"
  })
}

data "aws_iam_policy_document" "supplier_allocator_lambda" {
  statement {
    sid    = "KMSPermissions"
    effect = "Allow"

    actions = [
      "kms:Decrypt",
      "kms:GenerateDataKey",
    ]

    resources = [
      module.kms.key_arn,
    ]
  }

  statement {
    sid    = "AllowSQSRead"
    effect = "Allow"

    actions = [
      "sqs:ReceiveMessage",
      "sqs:DeleteMessage",
      "sqs:GetQueueAttributes"
    ]

    resources = [
      module.sqs_supplier_allocator.sqs_queue_arn
    ]
  }

  statement {
    sid    = "AllowSQSWrite"
    effect = "Allow"

    actions = [
      "sqs:SendMessage"
    ]

    resources = [
      module.sqs_letter_updates.sqs_queue_arn
    ]
  }

  statement {
    sid    = "AllowSupplierAllocatorDLQWrite"
    effect = "Allow"

    actions = [
      "sqs:SendMessage"
    ]

    resources = [
      module.sqs_supplier_allocator.sqs_dlq_arn
    ]
  }

  statement {
    sid    = "AllowConfigDynamoDBAccess"
    effect = "Allow"

    actions = [
      "dynamodb:GetItem",
      "dynamodb:Query",
    ]

    resources = [
      aws_dynamodb_table.supplier-configuration.arn,
      "${aws_dynamodb_table.supplier-configuration.arn}/index/*",
    ]
  }

  statement {
    sid    = "AllowQuotaDynamoDBAccess"
    effect = "Allow"

    actions = [
      "dynamodb:GetItem",
      "dynamodb:Query",
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:DeleteItem"
    ]

    resources = [
      aws_dynamodb_table.supplier-quotas.arn,
      aws_dynamodb_table.idempotency.arn,
      "${aws_dynamodb_table.supplier-quotas.arn}/index/*"
    ]
  }
}
