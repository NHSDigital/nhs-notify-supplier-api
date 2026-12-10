import { createHash, randomUUID } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";
import type { Letter, Supplier } from "@internal/datastore";
import { test as base, expect } from "@playwright/test";
import {
  LETTERQUEUE_TABLENAME,
  LETTERSTABLENAME,
  SUPPLIERTABLENAME,
  SUPPLIER_LETTERS,
} from "tests/constants/api-constants";
import { createValidRequestHeaders } from "tests/constants/request-headers";
import getRestApiGatewayBaseUrl from "./aws-gateway-helper";
import { createPreparedV1Event } from "./event-fixtures";
import { getLettersFromQueueViaIndex } from "./generate-fetch-test-data";

type LetterQueueFixture = {
  headers: ReturnType<typeof createValidRequestHeaders>;
  supplierId: string;
  seedLetter(priority?: number): Promise<{ id: string; sha256Hash: string }>;
};

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

/**
 * Gives a GET /letters test its own letter queue.
 *
 * GET /letters hides every letter it returns for the visibility timeout and
 * returns only part of a supplier's backlog, so assertions on a shared
 * supplier's list are not repeatable. Each test gets a new ENABLED supplier,
 * called through API Gateway directly (Apigee always maps to supplier1).
 *
 * seedLetter writes a PENDING letter to the letters table, then waits until
 * GET /letters/{id} returns it and the change stream has added it to the
 * queue index. It doesn't call GET /letters, which would hide the letter.
 *
 * Teardown deletes only the supplier, letters and queue rows the test owns.
 */
export const test = base.extend<
  { letterQueue: LetterQueueFixture },
  { apiGatewayBaseUrl: string }
>({
  apiGatewayBaseUrl: [
    // eslint-disable-next-line no-empty-pattern -- Playwright requires a destructured fixture parameter.
    async ({}, provide) => {
      await provide(await getRestApiGatewayBaseUrl());
    },
    { scope: "worker" },
  ],
  letterQueue: async ({ apiGatewayBaseUrl, request }, provide) => {
    const supplierId = `test-letter-list-${randomUUID()}`;
    const headers = createValidRequestHeaders(supplierId);
    const ownedItems = [
      new DeleteCommand({
        TableName: SUPPLIERTABLENAME,
        Key: { id: supplierId, apimId: supplierId },
      }),
    ];
    try {
      await docClient.send(
        new PutCommand({
          TableName: SUPPLIERTABLENAME,
          Item: {
            id: supplierId,
            apimId: supplierId,
            name: "Letter list test supplier",
            status: "ENABLED",
            updatedAt: new Date().toISOString(),
          } satisfies Supplier,
          ConditionExpression: "attribute_not_exists(id)",
        }),
      );
      await provide({
        headers,
        supplierId,
        async seedLetter(priority = 1) {
          const id = randomUUID();
          const { data, source, subject } = createPreparedV1Event({
            domainId: id,
          });
          const { campaignId, clientId, createdAt, templateId, url } = data;
          const sha256Hash = createHash("sha256").update(id).digest("hex");
          const specificationId = "test-specification";
          const groupId = `${clientId}-${campaignId}-${templateId}`;
          ownedItems.push(
            new DeleteCommand({
              TableName: LETTERSTABLENAME,
              Key: { id, supplierId },
            }),
            new DeleteCommand({
              TableName: LETTERQUEUE_TABLENAME,
              Key: { supplierId, letterId: id },
            }),
          );

          await docClient.send(
            new PutCommand({
              TableName: LETTERSTABLENAME,
              Item: {
                id,
                supplierId,
                status: "PENDING",
                supplierStatus: `${supplierId}#PENDING`,
                supplierStatusSk: createdAt,
                ttl: Math.floor(Date.now() / 1000) + 3600,
                priority,
                specificationId,
                groupId,
                sha256Hash,
                url,
                createdAt,
                updatedAt: createdAt,
                billingRef: specificationId,
                specificationBillingId: "test-billing",
                source,
                subject,
              } satisfies Letter,
              ConditionExpression: "attribute_not_exists(id)",
            }),
          );

          // The change stream populates the index; do not hide letters while waiting.
          await expect
            .poll(
              async () => {
                const [response, queued] = await Promise.all([
                  request.get(
                    `${apiGatewayBaseUrl}/${SUPPLIER_LETTERS}/${id}`,
                    { headers },
                  ),
                  getLettersFromQueueViaIndex(supplierId),
                ]);
                return {
                  status: response.status(),
                  queued: queued.some((letter) => letter.letterId === id),
                };
              },
              { timeout: 30_000, message: `Wait for fixture letter ${id}` },
            )
            .toEqual({ status: 200, queued: true });

          return { id, sha256Hash };
        },
      });
    } finally {
      await Promise.all(ownedItems.map((command) => docClient.send(command)));
    }
  },
});
