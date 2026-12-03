import { z } from "zod";

const EnvVarsSchema = z.object({
  SUPPLIERS_TABLE_NAME: z.string(),
  CLOUDWATCH_NAMESPACE: z.string(),
  APIM_SUPPLIER_ID_HEADER: z.string(),
  ENVIRONMENT: z.string(),
  CLIENT_CERTIFICATE_EXPIRATION_ALERT_DAYS: z.coerce.number().int(),
  PINO_LOG_LEVEL: z.coerce.string().optional(),
  LOG_REFERENCE: z.string().optional(),
});

export type EnvVars = z.infer<typeof EnvVarsSchema>;

export const envVars = EnvVarsSchema.parse(process.env);
