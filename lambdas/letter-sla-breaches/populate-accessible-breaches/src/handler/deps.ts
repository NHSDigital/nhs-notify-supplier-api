import { AthenaClient } from "@aws-sdk/client-athena";
import { CloudWatchClient } from "@aws-sdk/client-cloudwatch";
import { createLogger } from "@internal/helpers";
import { Logger } from "pino";
import { type EnvVars, parseEnvVars } from "./env";

export type Deps = {
  athenaClient: AthenaClient;
  cloudWatchClient: CloudWatchClient;
  logger: Logger;
  env: EnvVars;
};

export default function createDependenciesContainer(): Deps {
  const env = parseEnvVars(process.env);
  const athenaClient = new AthenaClient();
  const logger = createLogger({
    logLevel: env.PINO_LOG_LEVEL,
    logReference: env.LOG_REFERENCE,
  });

  return {
    athenaClient,
    cloudWatchClient: new CloudWatchClient(),
    logger,
    env,
  };
}
