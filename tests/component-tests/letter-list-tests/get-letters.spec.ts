import { expect } from "@playwright/test";
import {
  createHeaderWithNoCorrelationId,
  createInvalidRequestHeaders,
  createValidRequestHeaders,
} from "../../constants/request-headers";
import {
  getLettersWithRetry,
  isErrorResponse,
  isGetLettersResponse,
} from "../../helpers/generate-fetch-test-data";
import { SUPPLIER_LETTERS } from "../../constants/api-constants";
import { test } from "../../helpers/letter-list-fixture";
import { GetLetterResponseSchema } from "../../../lambdas/api-handler/src/contracts/letters";

test.describe("API Gateway Tests To Get List Of Pending Letters", () => {
  test("GET /letters returns the seeded letters with their hashes", async ({
    apiGatewayBaseUrl,
    letterQueue,
    request,
  }) => {
    const first = await letterQueue.seedLetter();
    const second = await letterQueue.seedLetter();
    const { responseBody, statusCode } = await getLettersWithRetry(
      request,
      apiGatewayBaseUrl,
      letterQueue.headers,
      { lettersLimit: "2", waitForVisibilityTimeout: false },
    );

    expect(statusCode).toBe(200);
    if (!isGetLettersResponse(responseBody)) {
      throw new Error("Expected GetLettersResponse body for 200 status");
    }
    expect(responseBody.data).toHaveLength(2);
    expect(
      responseBody.data.map(({ attributes, id }) => ({
        id,
        sha256Hash: attributes.sha256Hash,
      })),
    ).toEqual(expect.arrayContaining([first, second]));
  });

  test("GET /letters and GET /letters/{id} return the same hash", async ({
    apiGatewayBaseUrl,
    letterQueue,
    request,
  }) => {
    const { id, sha256Hash } = await letterQueue.seedLetter();
    const { responseBody, statusCode } = await getLettersWithRetry(
      request,
      apiGatewayBaseUrl,
      letterQueue.headers,
      { lettersLimit: "1", waitForVisibilityTimeout: false },
    );

    expect(statusCode).toBe(200);
    if (!isGetLettersResponse(responseBody)) {
      throw new Error("Expected GetLettersResponse body for 200 status");
    }
    expect(responseBody.data).toMatchObject([
      { id, attributes: { sha256Hash } },
    ]);
    const response = await request.get(
      `${apiGatewayBaseUrl}/${SUPPLIER_LETTERS}/${id}`,
      { headers: letterQueue.headers },
    );
    expect(response.status()).toBe(200);
    const letterResponseBody = GetLetterResponseSchema.parse(
      await response.json(),
    );
    expect(letterResponseBody.data.attributes.sha256Hash).toBe(sha256Hash);
  });

  test("GET /letters with invalid authentication should return 403", async ({
    apiGatewayBaseUrl,
    request,
  }) => {
    const headers = createInvalidRequestHeaders();
    const { responseBody, statusCode } = await getLettersWithRetry(
      request,
      apiGatewayBaseUrl,
      headers,
      {
        waitForVisibilityTimeout: false,
      },
    );
    expect(statusCode).toBe(403);
    expect(responseBody).toMatchObject({
      Message:
        "User is not authorized to access this resource with an explicit deny in an identity-based policy",
    });
  });

  test("GET /letters with empty correlationId should return 500", async ({
    apiGatewayBaseUrl,
    request,
  }) => {
    const headers = createHeaderWithNoCorrelationId();
    const { responseBody, statusCode } = await getLettersWithRetry(
      request,
      apiGatewayBaseUrl,
      headers,
      {
        waitForVisibilityTimeout: false,
      },
    );
    expect(statusCode).toBe(500);
    if (!isErrorResponse(responseBody)) {
      throw new Error("Expected ErrorResponse body for 500 status");
    }
    expect(responseBody.errors[0].code).toBe("NOTIFY_INTERNAL_SERVER_ERROR");
    expect(responseBody.errors[0].detail).toBe("Unexpected error");
  });

  test("GET /letters with invalid query param return 400", async ({
    apiGatewayBaseUrl,
    request,
  }) => {
    const headers = createValidRequestHeaders();
    const { responseBody, statusCode } = await getLettersWithRetry(
      request,
      apiGatewayBaseUrl,
      headers,
      {
        lettersLimit: "?",
        waitForVisibilityTimeout: false,
      },
    );
    expect(statusCode).toBe(400);
    expect(responseBody).toMatchObject({
      errors: [
        {
          id: "12345",
          code: "NOTIFY_INVALID_REQUEST",
          links: {
            about:
              "https://digital.nhs.uk/developer/api-catalogue/nhs-notify-supplier",
          },
          status: "400",
          title: "Invalid request",
          detail: "The limit parameter is not a number",
        },
      ],
    });
  });
});
