module "authorizer_lambda" {
  source = "https://github.com/NHSDigital/nhs-notify-shared-modules/releases/download/6.0.5/terraform-lambda.zip"

  aws_account_id = var.aws_account_id
  component      = var.component
  environment    = var.environment
  project        = var.project
  region         = var.region
  group          = var.group

  log_retention_in_days = var.log_retention_in_days
  kms_key_arn           = module.kms.key_arn

  iam_policy_document = {
    body = data.aws_iam_policy_document.authorizer_lambda.json
  }

  function_name = "authorizer"
  description   = "Authorizer for Suppliers API"

  memory  = 512
  timeout = 20
  runtime = local.nodejs_lambda_runtime

  function_s3_bucket      = local.acct.s3_buckets["lambda_function_artefacts"]["id"]
  function_code_base_path = local.aws_lambda_functions_dir_path
  function_code_dir       = "authorizer/dist"
  function_module_name    = "index"
  handler_function_name   = "handler"

  enable_lambda_insights   = false
  force_lambda_code_deploy = var.force_lambda_code_deploy

  log_destination_arn       = local.destination_arn
  odin_log_destination_arn  = local.odin_destination_arn
  log_subscription_role_arn = local.acct.log_subscription_role_arn

  lambda_env_vars = {
    CLOUDWATCH_NAMESPACE                     = "/aws/api-gateway/supplier/alarms",
    CLIENT_CERTIFICATE_EXPIRATION_ALERT_DAYS = 30,
    APIM_SUPPLIER_ID_HEADER                  = "NHSD-Supplier-ID",
    SUPPLIERS_TABLE_NAME                     = aws_dynamodb_table.suppliers.name
    LOG_REFERENCE                            = "AUTH"
    ENVIRONMENT                              = var.environment
  }
}

data "aws_iam_policy_document" "authorizer_lambda" {
  statement {
    sid    = "AllowPutMetricData"
    effect = "Allow"

    actions = [
      "cloudwatch:PutMetricData"
    ]

    resources = [
      "*"
    ]
  }

  statement {
    sid    = "AllowDynamoDBAccess"
    effect = "Allow"

    actions = [
      "dynamodb:Query"
    ]

    resources = [
      aws_dynamodb_table.suppliers.arn,
      "${aws_dynamodb_table.suppliers.arn}/index/supplier-apim-index"
    ]
  }
}
