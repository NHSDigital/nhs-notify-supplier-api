import { SQSEvent, SQSRecord } from "aws-lambda";
import pino from "pino";
import {
  LetterAlreadyExistsError,
  LetterRepository,
} from "@internal/datastore";
import { LetterRequestPreparedEventV2 } from "@nhsdigital/nhs-notify-event-schemas-letter-rendering";
import { LetterRequestPreparedEvent } from "@nhsdigital/nhs-notify-event-schemas-letter-rendering-v1";
import { makeIdempotent } from "@aws-lambda-powertools/idempotency";
import {
  $LetterStatusChangeEvent,
  LetterStatusChangeEvent,
} from "@nhsdigital/nhs-notify-event-schemas-supplier-api/src/events/letter-events";
import { MetricStatus, buildEMFObject } from "@internal/helpers";
import { Unit } from "aws-embedded-metrics";
import { $MinimumLetterEvent } from "../../../../common/types";
import createUpsertLetterHandler, {
  extractDimensionsFromLetterEvent,
} from "../upsert-handler";
import { Deps } from "../../config/deps";
import { EnvVars } from "../../config/env";
import packageJson from "../../../package.json";

jest.mock("@aws-lambda-powertools/idempotency", () => {
  const original = jest.requireActual("@aws-lambda-powertools/idempotency");
  return {
    ...original,
    makeIdempotent: jest.fn((fn, _) => fn),
  };
});

// mock the buildEMFObject function to just return its input so we can assert on it
jest.mock("@internal/helpers", () => {
  const original = jest.requireActual("@internal/helpers");
  return {
    ...original,
    buildEMFObject: jest.fn(original.buildEMFObject),
  };
});

const renderingSchemaVersion: string =
  packageJson.dependencies[
    "@nhsdigital/nhs-notify-event-schemas-letter-rendering"
  ];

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
      campaignId: "campaign1",
      templateId: "template1",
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

function createSupplierStatusChangeEventWithoutSupplier(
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
      supplierId: "",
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

describe("createUpsertLetterHandler", () => {
  const mockedDeps: jest.Mocked<Deps> = {
    letterRepo: {
      putLetter: jest.fn(),
      updateLetterStatus: jest.fn(),
    } as unknown as LetterRepository,
    logger: {
      error: jest.fn(),
      warn: jest.fn(),
      info: jest.fn(),
    } as unknown as pino.Logger,
    env: {
      LETTERS_TABLE_NAME: "LETTERS_TABLE_NAME",
      LETTER_TTL_HOURS: 12_960,
    } as EnvVars,
  } as Deps;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("processes all records successfully and returns no batch failures", async () => {
    const v2message = {
      letterEvent: createPreparedV2Event(),
      allocationDetails: {
        supplierSpec: {
          supplierId: "supplier1",
          specId: "spec1",
          priority: 10,
          billingId: "billing1",
        },
        allocationStatus: {
          status: "PENDING",
        },
      },
    };
    const v1message = {
      letterEvent: createPreparedV1Event(),
      allocationDetails: {
        supplierSpec: {
          supplierId: "supplier2",
          specId: "spec2",
          priority: 10,
          billingId: "billing2",
        },
        allocationStatus: {
          status: "PENDING",
        },
      },
    };

    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("msg1", JSON.stringify(v2message)),
      createSqsRecord("msg2", JSON.stringify(v1message)),
      createSqsRecord(
        "msg3",
        JSON.stringify(createSupplierStatusChangeEvent()),
      ),
    ]);

    const result = await createUpsertLetterHandler(mockedDeps)(
      evt,
      {} as any,
      {} as any,
    );

    expect(result).toBeDefined();
    if (!result) throw new Error("expected BatchResponse, got void");

    expect(result.batchItemFailures).toHaveLength(0);

    expect(mockedDeps.letterRepo.putLetter).toHaveBeenCalledTimes(2);
    expect(mockedDeps.letterRepo.updateLetterStatus).toHaveBeenCalledTimes(1);
    const insertedV2Letter = (mockedDeps.letterRepo.putLetter as jest.Mock).mock
      .calls[0][0];
    expect(insertedV2Letter.id).toBe("letter1");
    expect(insertedV2Letter.supplierId).toBe("supplier1");
    expect(insertedV2Letter.specificationId).toBe("spec1");
    expect(insertedV2Letter.billingRef).toBe("spec1");
    expect(insertedV2Letter.url).toBe("s3://letterDataBucket/letter1.pdf");
    expect(insertedV2Letter.status).toBe("PENDING");
    expect(insertedV2Letter.groupId).toBe("client1#campaign1#template1");
    expect(insertedV2Letter.source).toBe("/data-plane/letter-rendering/test");
    expect(insertedV2Letter.specificationBillingId).toBe("billing1");
    expect(insertedV2Letter.priority).toBe(10);

    const insertedV1Letter = (mockedDeps.letterRepo.putLetter as jest.Mock).mock
      .calls[1][0];
    expect(insertedV1Letter.id).toBe("letter1");
    expect(insertedV1Letter.supplierId).toBe("supplier2");
    expect(insertedV1Letter.specificationId).toBe("spec2");
    expect(insertedV1Letter.billingRef).toBe("spec2");
    expect(insertedV1Letter.url).toBe("s3://letterDataBucket/letter1.pdf");
    expect(insertedV1Letter.status).toBe("PENDING");
    expect(insertedV1Letter.groupId).toBe("client1#campaign1#template1");
    expect(insertedV1Letter.source).toBe("/data-plane/letter-rendering/test");
    expect(insertedV1Letter.specificationBillingId).toBe("billing2");
    expect(insertedV1Letter.priority).toBe(10);

    const updatedLetter = (
      mockedDeps.letterRepo.updateLetterStatus as jest.Mock
    ).mock.calls[0][0];
    expect(updatedLetter.id).toBe("f47ac10b-58cc-4372-a567-0e02b2c3d479");
    expect(updatedLetter.status).toBe("RETURNED");
    expect(updatedLetter.reasonCode).toBe("R07");
    expect(updatedLetter.reasonText).toBe("No such address");
    expect(updatedLetter.supplierId).toBe("supplier1");
    expect(buildEMFObject as jest.Mock).toHaveBeenCalledWith(
      "upsertLetter",
      {
        Supplier: "supplier1",
        GroupId: "client1#campaign1#template1",
        CampaignId: "campaign1",
        ClientId: "client1",
        Status: "PENDING",
        TemplateId: "template1",
      },
      expect.objectContaining({
        key: MetricStatus.Success,
        value: 1,
        unit: Unit.Count,
      }),
    );
  });

  test("processes all rejected records successfully and returns no batch failures", async () => {
    const v2message = {
      letterEvent: createPreparedV2Event(),
      allocationDetails: {
        supplierSpec: {
          supplierId: "unknown",
          specId: "unknown",
          priority: 0,
          billingId: "unknown",
        },
        allocationStatus: {
          status: "REJECTED",
          reasonCode: "NO_SUPPLIERS_AVAILABLE",
          reasonText: "No suppliers available for allocation of V2",
        },
      },
    };
    const v1message = {
      letterEvent: createPreparedV1Event(),
      allocationDetails: {
        supplierSpec: {
          supplierId: "unknown",
          specId: "unknown",
          priority: 0,
          billingId: "unknown",
        },
        allocationStatus: {
          status: "REJECTED",
          reasonCode: "NO_SUPPLIERS_AVAILABLE",
          reasonText: "No suppliers available for allocation of V1",
        },
      },
    };

    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("msg1", JSON.stringify(v2message)),
      createSqsRecord("msg2", JSON.stringify(v1message)),
      createSqsRecord(
        "msg3",
        JSON.stringify(createSupplierStatusChangeEvent()),
      ),
    ]);

    const result = await createUpsertLetterHandler(mockedDeps)(
      evt,
      {} as any,
      {} as any,
    );

    expect(result).toBeDefined();
    if (!result) throw new Error("expected BatchResponse, got void");
    expect(result.batchItemFailures).toHaveLength(0);

    expect(mockedDeps.letterRepo.putLetter).toHaveBeenCalledTimes(2);
    expect(mockedDeps.letterRepo.updateLetterStatus).toHaveBeenCalledTimes(1);
    const insertedV2Letter = (mockedDeps.letterRepo.putLetter as jest.Mock).mock
      .calls[0][0];
    expect(insertedV2Letter.id).toBe("letter1");
    expect(insertedV2Letter.supplierId).toBe("unknown");
    expect(insertedV2Letter.specificationId).toBe("unknown");
    expect(insertedV2Letter.billingRef).toBe("unknown");
    expect(insertedV2Letter.url).toBe("s3://letterDataBucket/letter1.pdf");
    expect(insertedV2Letter.status).toBe("REJECTED");
    expect(insertedV2Letter.reasonCode).toBe("NO_SUPPLIERS_AVAILABLE");
    expect(insertedV2Letter.reasonText).toBe(
      "No suppliers available for allocation of V2",
    );
    expect(insertedV2Letter.groupId).toBe("client1#campaign1#template1");
    expect(insertedV2Letter.source).toBe("/data-plane/letter-rendering/test");
    expect(insertedV2Letter.specificationBillingId).toBe("unknown");
    expect(insertedV2Letter.priority).toBe(0);

    const insertedV1Letter = (mockedDeps.letterRepo.putLetter as jest.Mock).mock
      .calls[1][0];
    expect(insertedV1Letter.id).toBe("letter1");
    expect(insertedV1Letter.supplierId).toBe("unknown");
    expect(insertedV1Letter.specificationId).toBe("unknown");
    expect(insertedV1Letter.billingRef).toBe("unknown");
    expect(insertedV1Letter.url).toBe("s3://letterDataBucket/letter1.pdf");
    expect(insertedV1Letter.status).toBe("REJECTED");
    expect(insertedV1Letter.reasonCode).toBe("NO_SUPPLIERS_AVAILABLE");
    expect(insertedV1Letter.reasonText).toBe(
      "No suppliers available for allocation of V1",
    );
    expect(insertedV1Letter.groupId).toBe("client1#campaign1#template1");
    expect(insertedV1Letter.source).toBe("/data-plane/letter-rendering/test");
    expect(insertedV1Letter.specificationBillingId).toBe("unknown");
    expect(insertedV1Letter.priority).toBe(0);

    const updatedLetter = (
      mockedDeps.letterRepo.updateLetterStatus as jest.Mock
    ).mock.calls[0][0];
    expect(updatedLetter.id).toBe("f47ac10b-58cc-4372-a567-0e02b2c3d479");
    expect(updatedLetter.status).toBe("RETURNED");
    expect(updatedLetter.reasonCode).toBe("R07");
    expect(updatedLetter.reasonText).toBe("No such address");
    expect(updatedLetter.supplierId).toBe("supplier1");
  });

  it("does not treat a second insert for the same letter as a failure", async () => {
    const v1message = {
      letterEvent: createPreparedV1Event(),
      allocationDetails: {
        supplierSpec: {
          supplierId: "supplier1",
          specId: "spec1",
          priority: 10,
          billingId: "billing1",
        },
        allocationStatus: {
          status: "PENDING",
        },
      },
    };
    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("msg2", JSON.stringify(v1message)),
    ]);
    (mockedDeps.letterRepo.putLetter as jest.Mock).mockRejectedValue(
      new LetterAlreadyExistsError("supplier1", "letter1"),
    );

    const result = await createUpsertLetterHandler(mockedDeps)(
      evt,
      {} as any,
      {} as any,
    );
    expect(result!.batchItemFailures).toEqual([]);
  });

  it("does not insert a letter if the same message is replayed", async () => {
    const v1message = {
      letterEvent: createPreparedV1Event(),
      allocationDetails: {
        supplierSpec: {
          supplierId: "supplier1",
          specId: "spec1",
          priority: 10,
          billingId: "billing1",
        },
        allocationStatus: {
          status: "PENDING",
        },
      },
    };
    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("msg2", JSON.stringify(v1message)),
    ]);
    (makeIdempotent as jest.Mock).mockImplementationOnce((_fn) => "supplier1");

    await createUpsertLetterHandler(mockedDeps)(evt, {} as any, {} as any);

    expect(mockedDeps.letterRepo.putLetter).not.toHaveBeenCalled();
  });

  test("unknown supplier has metric emitted with 'unknown' supplier dimension", async () => {
    const letterEvent = createSupplierStatusChangeEventWithoutSupplier();

    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("unknown-supplier", JSON.stringify(letterEvent)),
    ]);

    await createUpsertLetterHandler(mockedDeps)(evt, {} as any, {} as any);

    expect(buildEMFObject as jest.Mock).toHaveBeenCalledWith(
      "upsertLetter",
      {
        Supplier: "unknown",
        Status: "RETURNED",
        ClientId: "client_template",
        CampaignId: "unknown",
        GroupId: "client_template",
        TemplateId: "unknown",
      },
      expect.objectContaining({
        key: MetricStatus.Success,
        value: 1,
        unit: Unit.Count,
      }),
    );
  });

  test("extracts insert dimensions without allocation details", () => {
    const letterEvent = $MinimumLetterEvent.parse(createPreparedV2Event());
    const allocationDetails = {
      supplierSpec: {
        supplierId: "",
        specId: "spec1",
        priority: 10,
        billingId: "billing1",
      },
      allocationStatus: {
        status: "PENDING",
      },
    };

    expect(
      extractDimensionsFromLetterEvent(letterEvent, allocationDetails),
    ).toEqual({
      Supplier: "unknown",
      Status: "PENDING",
      ClientId: "client1",
      CampaignId: "campaign1",
      GroupId: "client1#campaign1#template1",
      TemplateId: "template1",
    });
  });
  test("extracts dimensions from a hash-separated group ID", () => {
    const event = createSupplierStatusChangeEvent();
    event.data.groupId = "client-1#campaign-1#template-1";
    const allocationDetails = {
      supplierSpec: {
        supplierId: "",
        specId: "spec1",
        priority: 10,
        billingId: "billing1",
      },
      allocationStatus: {
        status: "PENDING",
      },
    };

    expect(extractDimensionsFromLetterEvent(event, allocationDetails)).toEqual({
      Supplier: "supplier1",
      Status: "RETURNED",
      ClientId: "client-1",
      CampaignId: "campaign-1",
      GroupId: "client-1#campaign-1#template-1",
      TemplateId: "template-1",
    });
  });
  test("uses unknown update dimensions when group ID is empty or partial", async () => {
    const emptyGroupEvent = createSupplierStatusChangeEvent();
    emptyGroupEvent.data.groupId = "";
    const partialGroupEvent = createSupplierStatusChangeEvent({
      id: "23f1f09c-a555-4d9b-8405-0b33490bc921",
    });
    partialGroupEvent.data.groupId = "-campaign-template";
    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("empty-group", JSON.stringify(emptyGroupEvent)),
      createSqsRecord("partial-group", JSON.stringify(partialGroupEvent)),
    ]);

    const result = await createUpsertLetterHandler(mockedDeps)(
      evt,
      {} as any,
      {} as any,
    );

    expect(result!.batchItemFailures).toEqual([]);
    expect(buildEMFObject as jest.Mock).toHaveBeenCalledWith(
      "upsertLetter",
      {
        Supplier: "supplier1",
        Status: "RETURNED",
        ClientId: "unknown",
        CampaignId: "unknown",
        GroupId: "unknown",
        TemplateId: "unknown",
      },
      expect.objectContaining({ key: MetricStatus.Success }),
    );
    expect(buildEMFObject as jest.Mock).toHaveBeenCalledWith(
      "upsertLetter",
      {
        Supplier: "supplier1",
        Status: "RETURNED",
        ClientId: "unknown",
        CampaignId: "campaign",
        GroupId: "-campaign-template",
        TemplateId: "template",
      },
      expect.objectContaining({ key: MetricStatus.Success }),
    );
  });

  test("insert with missing client, campaign and template has metric emitted with 'unknown' dimensions", async () => {
    const letterEvent = createPreparedV2Event();
    letterEvent.data.clientId = "";
    delete letterEvent.data.campaignId;
    delete letterEvent.data.templateId;
    const message = {
      letterEvent,
      allocationDetails: {
        supplierSpec: {
          supplierId: "supplier1",
          specId: "spec1",
          priority: 10,
          billingId: "billing1",
        },
        allocationStatus: {
          status: "PENDING",
        },
      },
    };

    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("missing-fields", JSON.stringify(message)),
    ]);

    const result = await createUpsertLetterHandler(mockedDeps)(
      evt,
      {} as any,
      {} as any,
    );

    expect(result!.batchItemFailures).toEqual([]);
    expect(buildEMFObject as jest.Mock).toHaveBeenCalledWith(
      "upsertLetter",
      {
        ClientId: "unknown",
        CampaignId: "unknown",
        TemplateId: "unknown",
        Supplier: "supplier1",
        GroupId: "#unknown#unknown",
        Status: "PENDING",
      },
      expect.objectContaining({
        key: MetricStatus.Failure,
        value: 1,
        unit: Unit.Count,
      }),
    );
  });

  test("invalid JSON produces batch failure and logs error", async () => {
    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("bad-json", "this-is-not-json"),
    ]);

    const result = await createUpsertLetterHandler(mockedDeps)(
      evt,
      {} as any,
      {} as any,
    );

    expect(result).toBeDefined();
    if (!result) throw new Error("expected BatchResponse, got void");
    expect(result.batchItemFailures).toHaveLength(1);
    expect(result.batchItemFailures[0].itemIdentifier).toBe("bad-json");

    expect((mockedDeps.logger.error as jest.Mock).mock.calls[0][0]).toEqual(
      expect.objectContaining({
        description: "Error processing upsert of record",
        messageId: "bad-json",
      }),
    );
    expect(mockedDeps.letterRepo.putLetter).not.toHaveBeenCalled();
    expect(buildEMFObject as jest.Mock).toHaveBeenCalledWith(
      "upsertLetter",
      {
        Supplier: "unknown",
        Status: "unknown",
        ClientId: "unknown",
        CampaignId: "unknown",
        GroupId: "unknown",
        TemplateId: "unknown",
      },
      expect.objectContaining({
        key: MetricStatus.Failure,
        value: 1,
        unit: Unit.Count,
      }),
    );
  });

  test("invalid event type produces batch failure and logs error", async () => {
    const message = {
      letterEvent: { type: "unexpected type" },
    };

    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("bad-event-type", JSON.stringify(message)),
    ]);

    const result = await createUpsertLetterHandler(mockedDeps)(
      evt,
      {} as any,
      {} as any,
    );

    expect(result).toBeDefined();
    if (!result) throw new Error("expected BatchResponse, got void");
    expect(result.batchItemFailures).toHaveLength(1);
    expect(result.batchItemFailures[0].itemIdentifier).toBe("bad-event-type");
    expect(mockedDeps.letterRepo.putLetter).not.toHaveBeenCalled();
    expect(mockedDeps.letterRepo.updateLetterStatus).not.toHaveBeenCalled();
    expect((mockedDeps.logger.error as jest.Mock).mock.calls[0][0]).toEqual(
      expect.objectContaining({
        description: "Error processing upsert of record",
        messageId: "bad-event-type",
      }),
    );
  });

  test("no event type produces batch failure and logs error", async () => {
    const message = {
      letterEvent: { no: "type" },
    };

    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("bad-event-type", JSON.stringify(message)),
    ]);

    const result = await createUpsertLetterHandler(mockedDeps)(
      evt,
      {} as any,
      {} as any,
    );

    expect(result).toBeDefined();
    if (!result) throw new Error("expected BatchResponse, got void");
    expect(result.batchItemFailures).toHaveLength(1);
    expect(result.batchItemFailures[0].itemIdentifier).toBe("bad-event-type");
    expect(mockedDeps.letterRepo.putLetter).not.toHaveBeenCalled();
    expect(mockedDeps.letterRepo.updateLetterStatus).not.toHaveBeenCalled();
    expect((mockedDeps.logger.error as jest.Mock).mock.calls[0][0]).toEqual(
      expect.objectContaining({
        description: "Error processing upsert of record",
        messageId: "bad-event-type",
      }),
    );
  });

  test("invalid event produces batch failure and logs error", async () => {
    const message = {
      letterEvent: { someField: "invalid" },
      supplierSpec: { supplierId: "supplier1", specId: "spec1" },
    };
    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("bad-event", JSON.stringify(message)),
    ]);

    const result = await createUpsertLetterHandler(mockedDeps)(
      evt,
      {} as any,
      {} as any,
    );

    expect(result).toBeDefined();
    if (!result) throw new Error("expected BatchResponse, got void");
    expect(result.batchItemFailures).toHaveLength(1);
    expect(result.batchItemFailures[0].itemIdentifier).toBe("bad-event");
    expect(mockedDeps.letterRepo.putLetter).not.toHaveBeenCalled();
    expect(mockedDeps.letterRepo.updateLetterStatus).not.toHaveBeenCalled();
    expect((mockedDeps.logger.error as jest.Mock).mock.calls[0][0]).toEqual(
      expect.objectContaining({
        description: "Error processing upsert of record",
        messageId: "bad-event",
      }),
    );
    expect(buildEMFObject as jest.Mock).toHaveBeenCalledWith(
      "upsertLetter",
      {
        Supplier: "unknown",
        Status: "unknown",
        ClientId: "unknown",
        CampaignId: "unknown",
        GroupId: "unknown",
        TemplateId: "unknown",
      },
      expect.objectContaining({
        key: MetricStatus.Failure,
        value: 1,
        unit: Unit.Count,
      }),
    );
  });

  test("valid event type and invalid schema produces batch failure and logs error", async () => {
    const message = {
      letterEvent: {
        type: "uk.nhs.notify.letter-rendering.letter-request.prepared",
        some: "unexpected shape",
      },
    };

    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("bad-event-schema", JSON.stringify(message)),
    ]);

    const result = await createUpsertLetterHandler(mockedDeps)(
      evt,
      {} as any,
      {} as any,
    );

    expect(result).toBeDefined();
    if (!result) throw new Error("expected BatchResponse, got void");
    expect(result.batchItemFailures).toHaveLength(1);
    expect(result.batchItemFailures[0].itemIdentifier).toBe("bad-event-schema");
    expect(mockedDeps.letterRepo.putLetter).not.toHaveBeenCalled();
    expect(mockedDeps.letterRepo.updateLetterStatus).not.toHaveBeenCalled();
    expect((mockedDeps.logger.error as jest.Mock).mock.calls[0][0]).toEqual(
      expect.objectContaining({
        description: "Error processing upsert of record",
        messageId: "bad-event-schema",
      }),
    );
  });

  test("repository throwing for one record causes that message to be returned in batch failures while others succeed", async () => {
    (mockedDeps.letterRepo.putLetter as jest.Mock)
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error("ddb error"));

    const message1 = {
      letterEvent: createPreparedV2Event({
        id: "7b9a03ca-342a-4150-b56b-989109c45615",
        domainId: "ok",
      }),
      allocationDetails: {
        supplierSpec: {
          supplierId: "supplier1",
          specId: "spec1",
          priority: 10,
          billingId: "billing1",
        },
        allocationStatus: {
          status: "PENDING",
        },
      },
    };
    const message2 = {
      letterEvent: createPreparedV2Event({
        id: "7b9a03ca-342a-4150-b56b-989109c45616",
        domainId: "fail",
      }),
      allocationDetails: {
        supplierSpec: {
          supplierId: "supplier1",
          specId: "spec1",
          priority: 10,
          billingId: "billing1",
        },
        allocationStatus: {
          status: "PENDING",
        },
      },
    };
    const evt: SQSEvent = createSQSEvent([
      createSqsRecord("ok-msg", JSON.stringify(message1)),
      createSqsRecord("fail-msg", JSON.stringify(message2)),
    ]);

    const result = await createUpsertLetterHandler(mockedDeps)(
      evt,
      {} as any,
      {} as any,
    );

    expect(mockedDeps.letterRepo.putLetter).toHaveBeenCalledTimes(2);

    if (!result) throw new Error("expected BatchResponse, got void");
    expect(result.batchItemFailures).toHaveLength(1);
    expect(result.batchItemFailures[0].itemIdentifier).toBe("fail-msg");

    expect(mockedDeps.logger.error).toHaveBeenCalled();
  });
});
