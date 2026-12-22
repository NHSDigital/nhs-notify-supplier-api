import { expect, test } from "@playwright/test";
import { sendSnsEvent } from "tests/helpers/send-sns-event";
import { sendSqsEvent } from "tests/helpers/send-sqs-event";
import {
  createEventRemoveFields,
  createPendingAllocatedEvent,
  createPreparedV1Event,
} from "tests/helpers/event-fixtures";
import { AllocatedLetterSchema } from "nhs-notify-supplier-api-upsert-letter/src/handler/schemas";
import { randomUUID } from "node:crypto";
import { logger } from "tests/helpers/pino-logger";
import { createValidRequestHeaders } from "tests/constants/request-headers";
import getRestApiGatewayBaseUrl from "tests/helpers/aws-gateway-helper";
import { SUPPLIER_LETTERS, envName } from "tests/constants/api-constants";
import {
  pollSupplierAllocatorLogForError,
  pollSupplierAllocatorLogForResolvedSpec,
  pollUpsertLetterLogForWarning,
} from "tests/helpers/aws-cloudwatch-helper";
import { supplierDataSetup } from "tests/helpers/suppliers-setup-helper";
import { pollForLetterStatus } from "tests/helpers/poll-for-letters-helper";
import { releaseTestLetters } from "tests/helpers/letter-cleanup-helper";
import { getVariantsForAllocation } from "tests/helpers/allocation-helper";

let baseUrl: string;
const testLetterIds: string[] = [];

test.beforeAll(async () => {
  baseUrl = await getRestApiGatewayBaseUrl();
});

test.afterEach(() => releaseTestLetters(testLetterIds.splice(0)));

test.describe("Event Subscription SNS Tests", () => {
  test.setTimeout(180_000); // 3 minutes for long running polling
  test(`Verify that the publish event to nhs-${envName}-supapi-eventsub topic inserts data into db`, async ({
    request,
  }) => {
    const domainId = randomUUID();
    testLetterIds.push(domainId);
    logger.info(`Testing event subscription with domainId: ${domainId}`);
    const preparedEvent = createPreparedV1Event({ domainId });
    const response = await sendSnsEvent(preparedEvent);

    expect(response.MessageId).toBeTruthy();

    // poll supplier allocator to check if supplier has been allocated
    const message = await pollSupplierAllocatorLogForResolvedSpec(domainId);
    const supplierAllocatorLog = JSON.parse(message) as {
      msg?: { allocationDetails?: { supplierSpec?: { supplierId?: string } } };
    };
    const supplierId =
      supplierAllocatorLog.msg?.allocationDetails?.supplierSpec?.supplierId;

    logger.info(
      `Supplier ${supplierId} allocated to letter ${domainId} in supplier allocator lambda`,
    );
    if (!supplierId) {
      throw new Error("supplierId was not found in supplier allocator log");
    }

    // check if supplier exists in suppliers table
    await supplierDataSetup(supplierId);

    // poll for letter to be inserted in db with status PENDING
    const { letterStatus, statusCode } = await pollForLetterStatus(
      request,
      supplierId,
      domainId,
      baseUrl,
    );

    expect(statusCode).toBe(200);
    expect(letterStatus).toBe("PENDING");
  });

  const priorityVariants = [
    ["client3-abnormal-results", 9],
    ["client3-abnormal-results-braille", 10],
    ["client3-invites", 10],
    ["client3-invites-braille", 10],
  ] as const;
  function testVariantPriority(letterVariantId: string, priority: number) {
    test(`allocates ${letterVariantId} with priority ${priority}`, async ({
      request,
    }) => {
      const domainId = randomUUID();
      testLetterIds.push(domainId);
      const event = createPreparedV1Event({ domainId, letterVariantId });
      const response = await sendSnsEvent(event);
      expect(response.MessageId).toBeTruthy();

      const message = await pollSupplierAllocatorLogForResolvedSpec(domainId);
      const { allocationDetails } = AllocatedLetterSchema.parse(
        JSON.parse(message).msg,
      );
      const { supplierId } = allocationDetails.supplierSpec;
      await supplierDataSetup(supplierId);
      await pollForLetterStatus(request, supplierId, domainId, baseUrl);
      expect(allocationDetails.supplierSpec.priority).toBe(priority);
    });
  }
  for (const [letterVariantId, priority] of priorityVariants) {
    testVariantPriority(letterVariantId, priority);
  }

  test("Verify that the publish event with 'CANCELLED' status throws error", async ({
    request,
  }) => {
    const domainId = randomUUID();
    logger.info(`Testing event subscription with domainId: ${domainId}`);
    const preparedEvent = createPreparedV1Event({
      domainId,
      status: "CANCELLED",
    });
    const response = await sendSnsEvent(preparedEvent);

    expect(response.MessageId).toBeTruthy();

    // poll supplier allocator to check for error log for cancelled status
    await pollSupplierAllocatorLogForError(
      "Message did not match an expected schema",
      domainId,
    );

    const headers = createValidRequestHeaders();

    const getLetterResponse = await request.get(
      `${baseUrl}/${SUPPLIER_LETTERS}/${domainId}`,
      {
        headers,
      },
    );
    expect(getLetterResponse.status()).toBe(404);
  });
  // eslint-disable-next-line sonarjs/assertions-in-tests
  test("Verify that an error is logged for duplicates sent on the sqs queue", async () => {
    const domainId = randomUUID();
    testLetterIds.push(domainId);
    logger.info(`Testing event subscription with domainId: ${domainId}`);
    const pendingEvent = createPendingAllocatedEvent({ domainId });
    await sendSqsEvent(JSON.stringify(pendingEvent));
    const pendingEventDuplicate = createPendingAllocatedEvent({ domainId });
    await sendSqsEvent(JSON.stringify(pendingEventDuplicate));

    await pollUpsertLetterLogForWarning("Letter already exists", domainId);
  });

  for (const fieldToRemove of ["pageCount", "url"] as const) {
    test(`Verify that publish event with missing ${fieldToRemove} is handled correctly`, async () => {
      const domainId = `missing${fieldToRemove}-${randomUUID()}`;
      logger.info(
        `Testing missing ${fieldToRemove} with domainId: ${domainId}`,
      );

      const preparedEvent = createEventRemoveFields(fieldToRemove);
      preparedEvent.data.domainId = domainId;
      preparedEvent.data.letterVariantId = getVariantsForAllocation(1);

      const response = await sendSnsEvent(preparedEvent);

      expect(response.MessageId).toBeTruthy();
      await pollSupplierAllocatorLogForError(
        "Message did not match an expected schema",
        domainId,
      );
    });
  }
});
