import { expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import {
  createPendingEventBatchWithSameDomainId,
  createPreparedV1Event,
} from "tests/helpers/event-fixtures";
import { logger } from "tests/helpers/pino-logger";
import { sendSnsEvent } from "tests/helpers/send-sns-event";
import { sendSqsEventBatch } from "tests/helpers/send-sqs-event";
import {
  pollUpsertLetterLogForWarning,
  supplierIdFromSupplierAllocatorLog,
} from "tests/helpers/aws-cloudwatch-helper";
import { test } from "tests/helpers/letter-list-fixture";
import { releaseTestLetters } from "tests/helpers/letter-cleanup-helper";
import {
  SUPPLIER_LETTERS,
  VISIBILITY_TIMEOUT_SECONDS,
} from "tests/constants/api-constants";
import { supplierDataSetup } from "tests/helpers/suppliers-setup-helper";
import {
  checkLetterQueueTable,
  getLetterFromQueueById,
  getLettersWithRetry,
  isGetLettersResponse,
} from "tests/helpers/generate-fetch-test-data";
import {
  patchRequestHeaders,
  patchValidRequestBody,
} from "../apiGateway-tests/testCases/update-letter-status";

const testLetterIds: string[] = [];

test.afterEach(() => releaseTestLetters(testLetterIds.splice(0)));

test.describe("Letter Queue Tests", () => {
  test.setTimeout(180_000);

  test("Verify that the letter queue operation inserts data into the letter queue table for pending letters", async ({
    apiGatewayBaseUrl,
    request,
  }) => {
    const letterId = randomUUID();
    testLetterIds.push(letterId);
    const status = "ACCEPTED";

    logger.info(`Sending event with domainId: ${letterId}`);
    const preparedEvent = createPreparedV1Event({ domainId: letterId });
    const response = await sendSnsEvent(preparedEvent);

    expect(response.MessageId).toBeTruthy();

    const supplierId = await supplierIdFromSupplierAllocatorLog(letterId);

    await supplierDataSetup(supplierId);

    const [letterQueue, count] = await checkLetterQueueTable(
      supplierId,
      letterId,
    );
    expect(letterQueue).toBe(true);
    expect(count).toBe(1);

    // update the letter status to ACCEPTED and verify if letter queue table is cleaned up

    const headers = patchRequestHeaders(supplierId);
    const body = patchValidRequestBody(letterId, status);

    const patchResponse = await request.patch(
      `${apiGatewayBaseUrl}/${SUPPLIER_LETTERS}/${letterId}`,
      {
        headers,
        data: body,
      },
    );
    expect(patchResponse.status()).toBe(202);
    logger.info(
      `Updated letter status to ${status} for letterId ${letterId}, now polling letter queue table for cleanup confirmation`,
    );

    const [letterQueueAfterUpdate, countAfterUpdate] =
      await checkLetterQueueTable(supplierId, letterId, true);
    expect(letterQueueAfterUpdate).toBe(true);
    expect(countAfterUpdate).toBeUndefined();
  });

  test("Verify if the only one entry is inserted in the letter queue table for a batch of events with the same letterId", async () => {
    const letterId = randomUUID();
    const eventBatch = createPendingEventBatchWithSameDomainId({
      domainId: letterId,
    });
    logger.info(
      `Sending batch event with ${eventBatch.length} events ${letterId}`,
    );
    await sendSqsEventBatch(eventBatch.map((event) => JSON.stringify(event)));
    testLetterIds.push(letterId);

    logger.info(
      `Verifying duplicate queue inserts are ignored for the batch of events with same letterId ${letterId}`,
    );
    const [letterExists, itemCount] = await checkLetterQueueTable(
      "supplier1",
      letterId,
    );
    expect(letterExists).toBe(true);
    expect(itemCount).toBe(1);

    await pollUpsertLetterLogForWarning("Letter already exists", letterId);
  });

  test("GET /letters updates visibility timestamps and hides the letter on the next call", async ({
    apiGatewayBaseUrl,
    letterQueue,
    request,
  }) => {
    const { headers, supplierId } = letterQueue;
    const { id: letterId } = await letterQueue.seedLetter();
    const letter = await getLetterFromQueueById(supplierId, letterId);
    expect(letter.visibilityTimestamp).toBe(letter.queueTimestamp);
    expect(letter.lastReadTimestamp).toBeUndefined();

    const { responseBody, statusCode } = await getLettersWithRetry(
      request,
      apiGatewayBaseUrl,
      headers,
      { lettersLimit: "1", waitForVisibilityTimeout: false },
    );

    expect(statusCode).toBe(200);
    if (!isGetLettersResponse(responseBody)) {
      throw new Error("Expected GetLettersResponse body for 200 status");
    }
    expect(responseBody.data.map(({ id }) => id)).toEqual([letterId]);

    const visibilityTimestampBeforeGet = new Date(
      letter.visibilityTimestamp,
    ).getTime();
    const letterAfterGet = await getLetterFromQueueById(supplierId, letterId);
    const visibilityTimestampAfterGet = new Date(
      letterAfterGet.visibilityTimestamp,
    ).getTime();

    if (letterAfterGet.lastReadTimestamp === undefined) {
      throw new Error(
        "Expected lastReadTimestamp to be set after Get /letters",
      );
    }
    const lastReadTimestampAfterGet = new Date(
      letterAfterGet.lastReadTimestamp,
    ).getTime();

    // Verify visibility was pushed forward by at least the configured timeout
    expect(
      visibilityTimestampAfterGet - visibilityTimestampBeforeGet,
    ).toBeGreaterThanOrEqual(VISIBILITY_TIMEOUT_SECONDS * 1000);
    // Verify that lastReadTimestamp is set correctly
    expect(lastReadTimestampAfterGet).toEqual(
      visibilityTimestampAfterGet - VISIBILITY_TIMEOUT_SECONDS * 1000,
    );

    const { responseBody: secondResponseBody, statusCode: secondStatusCode } =
      await getLettersWithRetry(request, apiGatewayBaseUrl, headers, {
        lettersLimit: "1",
        waitForVisibilityTimeout: false,
      });

    expect(secondStatusCode).toBe(200);
    if (!isGetLettersResponse(secondResponseBody)) {
      throw new Error("Expected GetLettersResponse body for 200 status");
    }
    expect(secondResponseBody.data).toEqual([]);
  });
});
