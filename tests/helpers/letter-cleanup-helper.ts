import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { LETTERSTABLENAME } from "tests/constants/api-constants";
import { logger } from "./pino-logger";

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const POLL_INTERVAL_MS = 2000;

async function findLetters(
  id: string,
): Promise<{ supplierId: string; status: string }[]> {
  const { Items = [] } = await docClient.send(
    new QueryCommand({
      TableName: LETTERSTABLENAME,
      KeyConditionExpression: "id = :id",
      ExpressionAttributeValues: { ":id": id },
      ProjectionExpression: "supplierId, #status",
      ExpressionAttributeNames: { "#status": "status" },
      ConsistentRead: true,
    }),
  );
  return Items as { supplierId: string; status: string }[];
}

async function acceptLetter(id: string, supplierId: string): Promise<void> {
  try {
    await docClient.send(
      new UpdateCommand({
        TableName: LETTERSTABLENAME,
        Key: { id, supplierId },
        UpdateExpression:
          "SET #status = :accepted, previousStatus = #status, supplierStatus = :supplierStatus, updatedAt = :updatedAt",
        ConditionExpression: "#status = :pending",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":accepted": "ACCEPTED",
          ":pending": "PENDING",
          ":supplierStatus": `${supplierId}#ACCEPTED`,
          ":updatedAt": new Date().toISOString(),
        },
      }),
    );
  } catch (error) {
    // Something else moved the letter out of PENDING first.
    if (
      !(error instanceof Error) ||
      error.name !== "ConditionalCheckFailedException"
    ) {
      throw error;
    }
  }
}

async function releaseTestLetter(id: string, timeoutMs: number) {
  try {
    const deadline = Date.now() + timeoutMs;
    let letters = await findLetters(id);
    while (letters.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => {
        setTimeout(resolve, POLL_INTERVAL_MS);
      });
      letters = await findLetters(id);
    }
    if (letters.length === 0) {
      logger.warn(`Clean-up: letter ${id} was not found`);
      return;
    }
    await Promise.all(
      letters
        .filter(({ status }) => status === "PENDING")
        .map(({ supplierId }) => acceptLetter(id, supplierId)),
    );
  } catch (error) {
    logger.warn({ error }, `Clean-up: could not release letter ${id}`);
  }
}

/**
 * Best-effort clean-up: moves test letters from PENDING to ACCEPTED in the letters table, so the
 * change stream removes them from the supplier's letter queue and later GET /letters calls don't
 * return them. Letters are found by id alone, so this works whichever supplier the allocator chose.
 * Letters are created asynchronously, so it waits up to timeoutMs for each one. It never throws.
 * Like a supplier PATCH, each update emits a normal letter status event.
 */
export async function releaseTestLetters(
  letterIds: string[],
  timeoutMs = 30_000,
): Promise<void> {
  await Promise.all(letterIds.map((id) => releaseTestLetter(id, timeoutMs)));
}
