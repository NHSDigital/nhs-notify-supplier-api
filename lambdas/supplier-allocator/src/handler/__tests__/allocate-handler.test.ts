import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import { Context, SQSEvent, SQSRecord } from "aws-lambda";
import pino from "pino";
import { LetterRequestPreparedEventV2 } from "@nhsdigital/nhs-notify-event-schemas-letter-rendering";
import { LetterRequestPreparedEvent } from "@nhsdigital/nhs-notify-event-schemas-letter-rendering-v1";
import {
  $LetterStatusChangeEvent,
  LetterStatusChangeEvent,
} from "@nhsdigital/nhs-notify-event-schemas-supplier-api/src/events/letter-events";
import { makeIdempotent } from "@aws-lambda-powertools/idempotency";
import { MissingSupplierConfigError } from "@internal/datastore";
import createSupplierAllocatorHandler from "../allocate-handler";
import * as supplierConfig from "../../services/supplier-config";
import * as supplierQuotas from "../../services/supplier-quotas";
import * as allocationConfig from "../allocation-config";
import { Deps } from "../../config/deps";
import SupplierConfigValidationError from "../../errors/supplier-config-validation-error";
import packageJson from "../../../package.json";
import RejectedError from "../../errors/rejected-error";
import LogRefs from "../../config/log-references";
import { $MinimumLetterEvent } from "../../../../common/types";

const renderingSchemaVersion: string =
  packageJson.dependencies[
    "@nhsdigital/nhs-notify-event-schemas-letter-rendering"
  ];

jest.mock("../../services/supplier-config");
jest.mock("../../services/supplier-quotas");
jest.mock("../allocation-config");

jest.mock("@aws-lambda-powertools/idempotency", () => {
  const original = jest.requireActual("@aws-lambda-powertools/idempotency");
  return {
    ...original,
    makeIdempotent: jest.fn((fn, _) => fn),
  };
});

function createSQSEvent(records: SQSRecord[]): SQSEvent {
  return {
    Records: records,
  };
}

function createSqsRecord(msgId: string, body: string): SQSRecord {
  return {
    messageId: msgId,
    receiptHandle: "",
    body,
    attributes: {
      ApproximateReceiveCount: "",
      SentTimestamp: "",
      SenderId: "",
      ApproximateFirstReceiveTimestamp: "",
    },
    messageAttributes: {},
    md5OfBody: "",
    eventSource: "",
    eventSourceARN: "",
    awsRegion: "",
  };
}

function createPreparedV1Event(
  overrides: Partial<any> = {},
): LetterRequestPreparedEvent {
  const now = new Date().toISOString();

  return {
    specversion: "1.0",
    id: overrides.id ?? "7b9a03ca-342a-4150-b56b-989109c45613",
    source: "/data-plane/letter-rendering/test",
    subject: "client/client1/letter-request/letterRequest1",
    type: "uk.nhs.notify.letter-rendering.letter-request.prepared.v1",
    time: now,
    dataschema:
      "https://notify.nhs.uk/cloudevents/schemas/letter-rendering/letter-request.prepared.1.0.0.schema.json",
    dataschemaversion: "1.0.0",
    data: {
      domainId: overrides.domainId ?? "letter1",
      letterVariantId: "lv1",
      requestId: "request1",
      requestItemId: "requestItem1",
      requestItemPlanId: "requestItemPlan1",
      clientId: "client1",
      campaignId: overrides.campaignId ?? "campaign1",
      templateId: overrides.templateId ?? "template1",
      url: overrides.url ?? "s3://letterDataBucket/letter1.pdf",
      sha256Hash:
        "3a7bd3e2360a3d29eea436fcfb7e44c735d117c8f2f1d2d1e4f6e8f7e6e8f7e6",
      createdAt: now,
      pageCount: 1,
      status: "PREPARED",
    },
    traceparent: "00-0af7651916cd43dd8448eb211c803191-b7ad6b7169203331-01",
    recordedtime: now,
    severitynumber: 2,
    severitytext: "INFO",
    plane: "data",
  };
}

function createPreparedV2Event(
  overrides: Partial<any> = {},
): LetterRequestPreparedEventV2 {
  return {
    ...createPreparedV1Event(overrides),
    type: "uk.nhs.notify.letter-rendering.letter-request.prepared.v2",
    dataschema: `https://notify.nhs.uk/cloudevents/schemas/letter-rendering/letter-request.prepared.${renderingSchemaVersion}.schema.json`,
    dataschemaversion: renderingSchemaVersion,
  };
}

function createSupplierStatusChangeEvent(
  overrides: Partial<any> = {},
): LetterStatusChangeEvent {
  const now = new Date().toISOString();

  return $LetterStatusChangeEvent.parse({
    data: {
      domainId: overrides.domainId ?? "f47ac10b-58cc-4372-a567-0e02b2c3d479",
      groupId: "client_template",
      origin: {
        domain: "letter-rendering",
        event: "f47ac10b-58cc-4372-a567-0e02b2c3d479",
        source: "/data-plane/letter-rendering/prod/render-pdf",
        subject:
          "client/00f3b388-bbe9-41c9-9e76-052d37ee8988/letter-request/0o5Fs0EELR0fUjHjbCnEtdUwQe4_0o5Fs0EELR0fUjHjbCnEtdUwQe5",
      },
      reasonCode: "R07",
      reasonText: "No such address",
      specificationId: "1y3q9v1zzzz",
      billingRef: "1y3q9v1zzzz",
      status: "RETURNED",
      supplierId: "supplier1",
      specificationBillingId: "billing1",
    },
    datacontenttype: "application/json",
    dataschema:
      "https://notify.nhs.uk/cloudevents/schemas/supplier-api/letter.RETURNED.1.0.0.schema.json",
    dataschemaversion: "1.0.0",
    id: overrides.id ?? "23f1f09c-a555-4d9b-8405-0b33490bc920",
    plane: "data",
    recordedtime: now,
    severitynumber: 2,
    severitytext: "INFO",
    source: "/data-plane/supplier-api/prod/update-status",
    specversion: "1.0",
    subject:
      "letter-origin/letter-rendering/letter/f47ac10b-58cc-4372-a567-0e02b2c3d479",
    time: now,
    traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
    type: "uk.nhs.notify.supplier-api.letter.RETURNED.v1",
  });
}

function setupDefaultMocks() {
  (supplierConfig.getVariantDetails as jest.Mock).mockResolvedValue({
    id: "v1",
    volumeGroupId: "g1",
    priority: 1,
  });
  (supplierConfig.getVolumeGroupDetails as jest.Mock).mockResolvedValue({
    id: "g1",
    status: "PROD",
  });
  (allocationConfig.eligibleSuppliers as jest.Mock).mockResolvedValue({
    supplierAllocations: [{ supplier: "s1", variantId: "v1" }],
    suppliers: [{ id: "s1", name: "Supplier 1", status: "PROD" }],
  });
  (allocationConfig.preferredSupplierPack as jest.Mock).mockResolvedValue({
    id: "spec1",
    type: "A4",
    colour: false,
    duplex: false,
    billingId: "billing1",
  });
  (allocationConfig.filterSuppliersWithCapacity as jest.Mock).mockResolvedValue(
    [{ id: "s1", name: "Supplier 1", status: "PROD" }],
  );
  (allocationConfig.selectSupplierByFactor as jest.Mock).mockResolvedValue(
    "supplier1",
  );
  (allocationConfig.suppliersWithValidPack as jest.Mock).mockResolvedValue([
    { id: "s1", name: "Supplier 1", status: "PROD" },
  ]);
  (
    supplierQuotas.calculateSupplierAllocatedFactor as jest.Mock
  ).mockResolvedValue({
    supplierId: "supplier-1",
    factor: 0.5,
  });
}

describe("createSupplierAllocatorHandler", () => {
  const mockedDeps: jest.Mocked<Deps> = {
    logger: { error: jest.fn(), info: jest.fn() } as unknown as pino.Logger,
    env: {
      SUPPLIER_CONFIG_TABLE_NAME: "SupplierConfigTable",
      SUPPLIER_QUOTAS_TABLE_NAME: "SupplierQuotasTable",
      IDEMPOTENCY_TABLE_NAME: "IdempotencyTable",
    },
    sqsClient: { send: jest.fn() } as unknown as SQSClient,
    supplierConfigRepo: {
      ddbClient: {} as any,
      config: {} as any,
      getLetterVariant: jest.fn(),
      getVolumeGroup: jest.fn(),
      getSupplierAllocationsForVolumeGroup: jest.fn(),
      getSuppliersDetails: jest.fn(),
      getSupplierPacksForPackSpecification: jest.fn(),
      getPackSpecification: jest.fn(),
    },
    supplierQuotasRepo: {
      ddbClient: {} as any,
      config: {} as any,
      getOverallAllocation: jest.fn(),
      updateOverallAllocation: jest.fn(),
      getDailyAllocation: jest.fn(),
      updateDailyAllocation: jest.fn(),
    },
  } as unknown as Deps;

  beforeEach(() => {
    process.env.UPSERT_LETTERS_QUEUE_URL = "https://sqs.test.queue";
    process.env.SUPPLIER_ALLOCATOR_DLQ_URL =
      "https://sqs.test.queue/supplier-allocator-dlq";
    jest.clearAllMocks();
  });

  test("parses SNS notification and sends message to SQS queue for v2 event", async () => {
    const preparedEvent = createPreparedV2Event();
    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("msg1", JSON.stringify(preparedEvent)),
    ]);

    const minimumEvent = $MinimumLetterEvent.parse(preparedEvent);

    setupDefaultMocks();

    const handler = createSupplierAllocatorHandler(mockedDeps);
    const result = await handler(evt, {} as any, {} as any);

    expect(result).toBeDefined();
    if (!result) throw new Error("expected BatchResponse, got void");

    expect(result.batchItemFailures).toHaveLength(0);

    expect(mockedDeps.sqsClient.send).toHaveBeenCalledTimes(1);
    const sendCall = (mockedDeps.sqsClient.send as jest.Mock).mock.calls[0][0];
    expect(sendCall).toBeInstanceOf(SendMessageCommand);

    const messageBody = JSON.parse(sendCall.input.MessageBody);
    expect(messageBody.letterEvent).toEqual(minimumEvent);
    expect(messageBody.allocationDetails.supplierSpec).toEqual({
      supplierId: "supplier1",
      specId: "spec1",
      priority: 1,
      billingId: "billing1",
    });
    expect(messageBody.allocationDetails.allocationStatus).toEqual({
      status: "PENDING",
    });
  });

  test("parses SNS notification and sends message to SQS queue for v2 event without a campaignId and templateId", async () => {
    const preparedEvent = createPreparedV2Event({
      campaignId: "",
      templateId: "",
    });
    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("msg1", JSON.stringify(preparedEvent)),
    ]);

    const minimumEvent = $MinimumLetterEvent.parse(preparedEvent);

    setupDefaultMocks();

    const handler = createSupplierAllocatorHandler(mockedDeps);
    const result = await handler(evt, {} as any, {} as any);

    expect(result).toBeDefined();
    if (!result) throw new Error("expected BatchResponse, got void");

    expect(result.batchItemFailures).toHaveLength(0);

    expect(mockedDeps.sqsClient.send).toHaveBeenCalledTimes(1);
    const sendCall = (mockedDeps.sqsClient.send as jest.Mock).mock.calls[0][0];
    expect(sendCall).toBeInstanceOf(SendMessageCommand);

    const messageBody = JSON.parse(sendCall.input.MessageBody);
    expect(messageBody.letterEvent).toEqual(minimumEvent);
    expect(messageBody.allocationDetails.supplierSpec).toEqual({
      supplierId: "supplier1",
      specId: "spec1",
      priority: 1,
      billingId: "billing1",
    });
    expect(messageBody.allocationDetails.allocationStatus).toEqual({
      status: "PENDING",
    });
  });

  test("parses SNS notification and sends message to SQS queue for v1 event", async () => {
    const preparedEvent = createPreparedV1Event();

    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("msg1", JSON.stringify(preparedEvent)),
    ]);

    setupDefaultMocks();
    const handler = createSupplierAllocatorHandler(mockedDeps);
    const result = await handler(evt, {} as any, {} as any);

    expect(result).toBeDefined();
    if (!result) throw new Error("expected BatchResponse, got void");

    expect(result.batchItemFailures).toHaveLength(0);

    expect(mockedDeps.sqsClient.send).toHaveBeenCalledTimes(1);
    const sendCall = (mockedDeps.sqsClient.send as jest.Mock).mock.calls[0][0];
    const messageBody = JSON.parse(sendCall.input.MessageBody);
    expect(messageBody.allocationDetails.supplierSpec).toEqual({
      supplierId: "supplier1",
      specId: "spec1",
      priority: 1,
      billingId: "billing1",
    });
    expect(messageBody.allocationDetails.allocationStatus).toEqual({
      status: "PENDING",
    });
  });

  test("returns batch failure for Update event", async () => {
    const preparedEvent = createSupplierStatusChangeEvent();

    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("invalid-event", JSON.stringify(preparedEvent)),
    ]);

    const handler = createSupplierAllocatorHandler(mockedDeps);
    const result = await handler(evt, {} as any, {} as any);

    expect(result).toBeDefined();
    if (!result) throw new Error("expected BatchResponse, got void");

    expect(result.batchItemFailures).toHaveLength(1);
    expect(result.batchItemFailures[0].itemIdentifier).toBe("invalid-event");
    expect((mockedDeps.logger.error as jest.Mock).mock.calls).toHaveLength(1);
  });

  test("unwraps EventBridge envelope and extracts event details", async () => {
    const preparedEvent = createPreparedV2Event({ domainId: "letter-test" });

    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("msg1", JSON.stringify(preparedEvent)),
    ]);

    const handler = createSupplierAllocatorHandler(mockedDeps);
    await handler(evt, {} as any, {} as any);

    const sendCall = (mockedDeps.sqsClient.send as jest.Mock).mock.calls[0][0];
    const messageBody = JSON.parse(sendCall.input.MessageBody);
    expect(messageBody.letterEvent.data.domainId).toBe("letter-test");
  });

  test("Throws batch failure when event type is unsupported", async () => {
    const preparedEvent = {
      ...createPreparedV2Event(),
      type: "unsupported.event.type",
    };

    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("msg1", JSON.stringify(preparedEvent)),
    ]);

    const handler = createSupplierAllocatorHandler(mockedDeps);
    const result = await handler(evt, {} as any, {} as any);

    expect(result).toBeDefined();
    if (!result) throw new Error("expected BatchResponse, got void");

    expect(result.batchItemFailures).toHaveLength(1);
    expect(result.batchItemFailures[0].itemIdentifier).toBe("msg1");
    expect((mockedDeps.logger.error as jest.Mock).mock.calls).toHaveLength(1);
  });

  test("processes multiple messages in batch", async () => {
    const evt: SQSEvent = createSQSEvent([
      createSqsRecord(
        "msg1",
        JSON.stringify(createPreparedV2Event({ domainId: "letter1" })),
      ),
      createSqsRecord(
        "msg2",
        JSON.stringify(createPreparedV2Event({ domainId: "letter2" })),
      ),
    ]);

    const handler = createSupplierAllocatorHandler(mockedDeps);
    const result = await handler(evt, {} as any, {} as any);

    expect(result).toBeDefined();
    if (!result) throw new Error("expected BatchResponse, got void");

    expect(result.batchItemFailures).toHaveLength(0);
    expect(mockedDeps.sqsClient.send).toHaveBeenCalledTimes(2);
  });

  test("returns batch failure for invalid JSON", async () => {
    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("bad-json", "this-is-not-json"),
    ]);

    const handler = createSupplierAllocatorHandler(mockedDeps);
    const result = await handler(evt, {} as any, {} as any);

    expect(result).toBeDefined();
    if (!result) throw new Error("expected BatchResponse, got void");

    expect(result.batchItemFailures).toHaveLength(1);
    expect(result.batchItemFailures[0].itemIdentifier).toBe("bad-json");
    expect((mockedDeps.logger.error as jest.Mock).mock.calls).toHaveLength(1);
  });

  test("returns batch failure when event type is missing", async () => {
    const event = { no: "type" };

    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("no-type", JSON.stringify(event)),
    ]);

    const handler = createSupplierAllocatorHandler(mockedDeps);
    const result = await handler(evt, {} as any, {} as any);
    if (!result) throw new Error("expected BatchResponse, got void");

    expect(result.batchItemFailures).toHaveLength(1);
    expect(result.batchItemFailures[0].itemIdentifier).toBe("no-type");
  });

  test("returns batch failure when UPSERT_LETTERS_QUEUE_URL is not set", async () => {
    const preparedEvent = createPreparedV2Event();

    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("msg1", JSON.stringify(preparedEvent)),
    ]);

    setupDefaultMocks();
    delete process.env.UPSERT_LETTERS_QUEUE_URL;

    const handler = createSupplierAllocatorHandler(mockedDeps);
    const result = await handler(evt, {} as any, {} as any);
    if (!result) throw new Error("expected BatchResponse, got void");

    expect(result.batchItemFailures).toHaveLength(1);
    expect(result.batchItemFailures[0].itemIdentifier).toBe("msg1");
    expect((mockedDeps.logger.error as jest.Mock).mock.calls[0][0].err).toEqual(
      expect.objectContaining({
        message: "UPSERT_LETTERS_QUEUE_URL not configured",
      }),
    );
  });

  test("handles SQS send errors and returns batch failure", async () => {
    const preparedEvent = createPreparedV2Event();

    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("msg1", JSON.stringify(preparedEvent)),
    ]);

    const sqsError = new Error("SQS send failed");
    (mockedDeps.sqsClient.send as jest.Mock).mockRejectedValueOnce(sqsError);

    const handler = createSupplierAllocatorHandler(mockedDeps);
    const result = await handler(evt, {} as any, {} as any);
    if (!result) throw new Error("expected BatchResponse, got void");

    expect(result.batchItemFailures).toHaveLength(1);
    expect(result.batchItemFailures[0].itemIdentifier).toBe("msg1");
    expect((mockedDeps.logger.error as jest.Mock).mock.calls).toHaveLength(1);
  });

  test("processes mixed batch with successes and failures", async () => {
    const evt: SQSEvent = createSQSEvent([
      createSqsRecord(
        "ok-msg",
        JSON.stringify(createPreparedV2Event({ domainId: "letter1" })),
      ),
      createSqsRecord("fail-msg", "invalid-json"),
      createSqsRecord(
        "ok-msg-2",
        JSON.stringify(createPreparedV2Event({ domainId: "letter2" })),
      ),
    ]);

    const handler = createSupplierAllocatorHandler(mockedDeps);
    const result = await handler(evt, {} as any, {} as any);
    if (!result) throw new Error("expected BatchResponse, got void");

    expect(result.batchItemFailures).toHaveLength(1);
    expect(result.batchItemFailures[0].itemIdentifier).toBe("fail-msg");

    expect(mockedDeps.sqsClient.send).toHaveBeenCalledTimes(2);
  });

  test("sends correct queue URL in SQS message command", async () => {
    const preparedEvent = createPreparedV2Event();

    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("msg1", JSON.stringify(preparedEvent)),
    ]);

    const queueUrl = "https://sqs.eu-west-2.amazonaws.com/123456789/test-queue";
    process.env.UPSERT_LETTERS_QUEUE_URL = queueUrl;

    const handler = createSupplierAllocatorHandler(mockedDeps);
    await handler(evt, {} as any, {} as any);

    const sendCall = (mockedDeps.sqsClient.send as jest.Mock).mock.calls[0][0];
    expect(sendCall.input.QueueUrl).toBe(queueUrl);
  });

  const rejectWith = (mock: jest.Mock, errorMessage: string) =>
    mock.mockRejectedValueOnce(new Error(errorMessage));

  const throwAny = (mock: jest.Mock) =>
    mock.mockRejectedValueOnce("anything that is not an Error");

  const nonSupplierConfigValidationErrorCases = [
    {
      name: "getVolumeGroupDetails",
      errorMessage: "Volume group retrieval failed",
      setup: () =>
        rejectWith(
          supplierConfig.getVolumeGroupDetails as jest.Mock,
          "Volume group retrieval failed",
        ),
    },
    {
      name: "eligibleSuppliers",
      errorMessage: "Eligible suppliers retrieval failed",
      setup: () =>
        rejectWith(
          allocationConfig.eligibleSuppliers as jest.Mock,
          "Eligible suppliers retrieval failed",
        ),
    },
    {
      name: "preferredSupplierPack",
      errorMessage: "Preferred supplier pack retrieval failed",
      setup: () =>
        rejectWith(
          allocationConfig.preferredSupplierPack as jest.Mock,
          "Preferred supplier pack retrieval failed",
        ),
    },
    {
      name: "suppliersWithValidPack",
      errorMessage: "Suppliers with valid pack retrieval failed",
      setup: () =>
        rejectWith(
          allocationConfig.suppliersWithValidPack as jest.Mock,
          "Suppliers with valid pack retrieval failed",
        ),
    },
    {
      name: "filterSuppliersWithCapacity",
      errorMessage: "Filter suppliers with capacity failed",
      setup: () =>
        rejectWith(
          allocationConfig.filterSuppliersWithCapacity as jest.Mock,
          "Filter suppliers with capacity failed",
        ),
    },
    {
      name: "selectSupplierByFactor",
      errorMessage: "Select supplier by factor failed",
      setup: () =>
        rejectWith(
          allocationConfig.selectSupplierByFactor as jest.Mock,
          "Select supplier by factor failed",
        ),
    },
    {
      name: "unexpectedError",
      errorMessage: "Unknown error",
      setup: () =>
        throwAny(allocationConfig.selectSupplierByFactor as jest.Mock),
    },
  ];

  test.each(nonSupplierConfigValidationErrorCases)(
    "returns batch failure when %s rejects with a non-SupplierConfigValidationError",
    async ({ errorMessage, setup }) => {
      const preparedEvent = createPreparedV2Event();
      const evt: SQSEvent = createSQSEvent([
        createSqsRecord("msg1", JSON.stringify(preparedEvent)),
      ]);

      setup();

      const handler = createSupplierAllocatorHandler(mockedDeps);
      const result = await handler(evt, {} as any, {} as any);
      if (!result) throw new Error("expected BatchResponse, got void");

      expect((mockedDeps.logger.error as jest.Mock).mock.calls).toHaveLength(1);
      expect((mockedDeps.logger.error as jest.Mock).mock.calls[0][0]).toEqual(
        expect.objectContaining({
          description: "Error processing allocation of record",
        }),
      );
      expect(result.batchItemFailures).toHaveLength(1);
      expect(result.batchItemFailures[0].itemIdentifier).toBe("msg1");
      expect(mockedDeps.sqsClient.send).not.toHaveBeenCalled();

      expect(errorMessage).toBeDefined();
    },
  );

  it("rejects the letter when a RejectedError is thrown", async () => {
    const preparedEvent = createPreparedV2Event();
    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("msg1", JSON.stringify(preparedEvent)),
    ]);
    const minimumEvent = $MinimumLetterEvent.parse(preparedEvent);

    setupDefaultMocks();
    (allocationConfig.preferredSupplierPack as jest.Mock).mockRejectedValueOnce(
      new RejectedError("No eligible packs found"),
    );

    const handler = createSupplierAllocatorHandler(mockedDeps);
    const result = await handler(evt, {} as any, {} as any);
    if (!result) throw new Error("expected BatchResponse, got void");

    expect((mockedDeps.logger.error as jest.Mock).mock.calls).toHaveLength(1);
    expect((mockedDeps.logger.error as jest.Mock).mock.calls[0][0]).toEqual(
      expect.objectContaining({
        description: "Letter request rejected",
      }),
    );
    expect(mockedDeps.sqsClient.send).toHaveBeenCalledTimes(1);
    const sendCall = (mockedDeps.sqsClient.send as jest.Mock).mock.calls[0][0];
    expect(sendCall).toBeInstanceOf(SendMessageCommand);

    const messageBody = JSON.parse(sendCall.input.MessageBody);
    expect(messageBody.letterEvent).toEqual(minimumEvent);
    expect(messageBody.allocationDetails.supplierSpec).toEqual({
      supplierId: "unknown",
      specId: "unknown",
      priority: 0,
      billingId: "unknown",
    });
    expect(messageBody.allocationDetails.allocationStatus).toEqual({
      status: "REJECTED",
      reasonCode: "NO_SUPPLIERS_AVAILABLE",
      reasonText: "No eligible packs found",
    });
  });

  describe("Dead letter queue", () => {
    it.each([
      ["DRAFT", createPreparedV1Event],
      ["INT", createPreparedV1Event],
      ["DISABLED", createPreparedV1Event],
      ["DRAFT", createPreparedV2Event],
      ["INT", createPreparedV2Event],
      ["DISABLED", createPreparedV2Event],
    ] as const)(
      "places the original record on the DLQ when the letter variant status is %s (%#)",
      async (status, createPreparedEvent) => {
        const body = JSON.stringify(createPreparedEvent());
        const evt = createSQSEvent([createSqsRecord("msg1", body)]);

        setupDefaultMocks();
        jest
          .mocked(supplierConfig.getVariantDetails)
          .mockImplementationOnce(
            jest.requireActual<typeof supplierConfig>(
              "../../services/supplier-config",
            ).getVariantDetails,
          );
        jest
          .mocked(mockedDeps.supplierConfigRepo.getLetterVariant)
          .mockResolvedValueOnce({
            id: "lv1",
            name: "Letter variant",
            type: "STANDARD",
            volumeGroupId: "g1",
            status,
            priority: 1,
            packSpecificationIds: ["spec1"],
          });

        const handler = createSupplierAllocatorHandler(mockedDeps);
        const result = await handler(evt, {} as Context, jest.fn());
        if (!result) throw new Error("expected BatchResponse, got void");

        expect(result.batchItemFailures).toEqual([]);
        expect(mockedDeps.sqsClient.send).toHaveBeenCalledTimes(1);
        expect(mockedDeps.sqsClient.send).toHaveBeenCalledWith(
          expect.objectContaining({
            input: {
              QueueUrl: "https://sqs.test.queue/supplier-allocator-dlq",
              MessageBody: body,
            },
          }),
        );
        expect(supplierConfig.getVolumeGroupDetails).not.toHaveBeenCalled();
        expect(supplierQuotas.updateSupplierAllocation).not.toHaveBeenCalled();
        expect(mockedDeps.logger.error).toHaveBeenCalledWith({
          logRef: LogRefs.INACTIVE_LETTER_VARIANT.code,
          description: LogRefs.INACTIVE_LETTER_VARIANT.description,
          variantId: "lv1",
          status,
        });
        expect(mockedDeps.logger.error).toHaveBeenCalledWith(
          expect.objectContaining({
            logRef: LogRefs.ERROR_PROCESSING_ALLOCATION.code,
            err: new SupplierConfigValidationError(
              "Letter variant with id lv1 is not active",
            ),
            messageId: "msg1",
            message: body,
          }),
        );
        expect(mockedDeps.logger.info).toHaveBeenCalledWith(
          expect.objectContaining({
            logRef: LogRefs.SENDING_DLQ_MESSAGE.code,
            messageId: "msg1",
          }),
        );
      },
    );

    it("places the record on the DLQ when no suppliers are found for pack specification", async () => {
      const preparedEvent = createPreparedV2Event();
      const evt: SQSEvent = createSQSEvent([
        createSqsRecord("msg1", JSON.stringify(preparedEvent)),
      ]);

      setupDefaultMocks();
      (allocationConfig.suppliersWithValidPack as jest.Mock).mockResolvedValue(
        [],
      );

      const handler = createSupplierAllocatorHandler(mockedDeps);
      const result = await handler(evt, {} as any, {} as any);
      if (!result) throw new Error("expected BatchResponse, got void");

      expect((mockedDeps.logger.error as jest.Mock).mock.calls).toHaveLength(1);
      expect((mockedDeps.logger.error as jest.Mock).mock.calls[0][0]).toEqual(
        expect.objectContaining({
          description: "Error processing allocation of record",
        }),
      );

      expect(result.batchItemFailures).toHaveLength(0);
      expect(mockedDeps.sqsClient.send).toHaveBeenCalledTimes(1);

      const sendCall = (mockedDeps.sqsClient.send as jest.Mock).mock
        .calls[0][0];
      expect(sendCall).toBeInstanceOf(SendMessageCommand);
      expect(sendCall.input.QueueUrl).toBe(
        "https://sqs.test.queue/supplier-allocator-dlq",
      );
      expect(sendCall.input.MessageBody).toBe(JSON.stringify(preparedEvent));
    });

    test.each([
      new SupplierConfigValidationError("Failed to retrieve supplier config"),
      new MissingSupplierConfigError("Failed to retrieve supplier config"),
    ])(
      "places the record on the DLQ when supplier config retrieval fails",
      async (configError: Error) => {
        const preparedEvent = createPreparedV2Event();

        const evt: SQSEvent = createSQSEvent([
          createSqsRecord("msg1", JSON.stringify(preparedEvent)),
        ]);

        (supplierConfig.getVariantDetails as jest.Mock).mockRejectedValueOnce(
          configError,
        );

        const handler = createSupplierAllocatorHandler(mockedDeps);
        const result = await handler(evt, {} as any, {} as any);
        if (!result) throw new Error("expected BatchResponse, got void");
        expect((mockedDeps.logger.error as jest.Mock).mock.calls).toHaveLength(
          1,
        );
        expect((mockedDeps.logger.error as jest.Mock).mock.calls[0][0]).toEqual(
          expect.objectContaining({
            description: "Error processing allocation of record",
            err: configError,
          }),
        );
        expect(result.batchItemFailures).toHaveLength(0);
        expect(mockedDeps.sqsClient.send).toHaveBeenCalledTimes(1);
        const sendCall = (mockedDeps.sqsClient.send as jest.Mock).mock
          .calls[0][0];
        expect(sendCall.input.QueueUrl).toBe(
          "https://sqs.test.queue/supplier-allocator-dlq",
        );
        expect(sendCall.input.MessageBody).toBe(JSON.stringify(preparedEvent));
      },
    );

    it("returns batch failure when DLQ not configured", async () => {
      const preparedEvent = createPreparedV2Event();
      const evt: SQSEvent = createSQSEvent([
        createSqsRecord("msg1", JSON.stringify(preparedEvent)),
      ]);

      const configError = new SupplierConfigValidationError(
        "Failed to retrieve supplier config",
      );
      (supplierConfig.getVariantDetails as jest.Mock).mockRejectedValueOnce(
        configError,
      );

      setupDefaultMocks();
      delete process.env.SUPPLIER_ALLOCATOR_DLQ_URL;

      const handler = createSupplierAllocatorHandler(mockedDeps);
      const result = await handler(evt, {} as any, {} as any);
      if (!result) throw new Error("expected BatchResponse, got void");

      expect(result.batchItemFailures).toHaveLength(1);
      expect(result.batchItemFailures[0].itemIdentifier).toBe("msg1");
      expect((mockedDeps.logger.error as jest.Mock).mock.calls).toHaveLength(2);
    });

    it("returns batch failure when sending to DLQ fails", async () => {
      const preparedEvent = createPreparedV2Event();
      const evt: SQSEvent = createSQSEvent([
        createSqsRecord("msg1", JSON.stringify(preparedEvent)),
      ]);

      setupDefaultMocks();
      (allocationConfig.suppliersWithValidPack as jest.Mock).mockResolvedValue(
        [],
      );
      (mockedDeps.sqsClient.send as jest.Mock).mockRejectedValueOnce(
        new Error("DLQ send failed"),
      );

      const handler = createSupplierAllocatorHandler(mockedDeps);
      const result = await handler(evt, {} as any, {} as any);
      if (!result) throw new Error("expected BatchResponse, got void");

      expect(result.batchItemFailures).toHaveLength(1);
      expect(result.batchItemFailures[0].itemIdentifier).toBe("msg1");
      expect((mockedDeps.logger.error as jest.Mock).mock.calls).toHaveLength(2);
    });
  });

  test("does not call selectSupplierByFactor for suppliers with capacity when there are no suppliers with capacity", async () => {
    setupDefaultMocks();
    (
      allocationConfig.filterSuppliersWithCapacity as jest.Mock
    ).mockResolvedValue([]);

    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("msg1", JSON.stringify(createPreparedV2Event())),
    ]);

    const handler = createSupplierAllocatorHandler(mockedDeps);
    const result = await handler(evt, {} as any, {} as any);
    if (!result) throw new Error("expected BatchResponse, got void");

    expect(result.batchItemFailures).toHaveLength(0);
    expect(allocationConfig.selectSupplierByFactor).toHaveBeenCalledWith(
      expect.any(Array),
      expect.any(Array),
      "letter1",
      mockedDeps,
    );
  });

  test("falls back to the second selectSupplierByFactor call when the first returns undefined", async () => {
    setupDefaultMocks();
    (allocationConfig.selectSupplierByFactor as jest.Mock)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("supplier1");

    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("msg1", JSON.stringify(createPreparedV2Event())),
    ]);

    const handler = createSupplierAllocatorHandler(mockedDeps);
    const result = await handler(evt, {} as any, {} as any);
    if (!result) throw new Error("expected BatchResponse, got void");

    expect(result.batchItemFailures).toHaveLength(0);
    expect(allocationConfig.selectSupplierByFactor).toHaveBeenCalledTimes(2);
  });

  test("does not process a message more than once due to idempotency wrapper", async () => {
    const preparedEvent = createPreparedV2Event();
    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("msg1", JSON.stringify(preparedEvent)),
    ]);

    setupDefaultMocks();
    (makeIdempotent as jest.Mock).mockImplementationOnce((_fn) => "supplier1");

    const handler = createSupplierAllocatorHandler(mockedDeps);
    await handler(evt, {} as any, {} as any);

    expect(makeIdempotent).toHaveBeenCalledTimes(1);
    expect(mockedDeps.sqsClient.send).not.toHaveBeenCalled();
  });
});
