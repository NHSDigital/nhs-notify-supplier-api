import { z } from "zod";

const EnvVarsSchema = z.object({
  ATHENA_WORKGROUP: z.string(),
  ATHENA_DATABASE: z.string(),
  EVENT_CACHE_TABLE_NAME: z.string(),
  SUBSCRIPTION_TABLE_NAME: z.string(),
  LETTER_VARIANTS_TABLE_NAME: z.string(),
  SUPPLIER_TABLE_NAME: z.string(),
  ACCESSIBLE_SLA_DAYS: z.coerce.number().int().positive(),
  ALARM_NAME_PREFIX: z.string().min(1),
  AWS_LAMBDA_FUNCTION_NAME: z.string().min(1),
  PINO_LOG_LEVEL: z.string().optional(),
  LOG_REFERENCE: z.string().optional(),
});

export type EnvVars = z.infer<typeof EnvVarsSchema>;

// Parsed on demand rather than at import so that importing this package
// (e.g. when automocked in tests) doesn't require the environment to be set
export const parseEnvVars = (env: NodeJS.ProcessEnv): EnvVars =>
  EnvVarsSchema.parse(env);
