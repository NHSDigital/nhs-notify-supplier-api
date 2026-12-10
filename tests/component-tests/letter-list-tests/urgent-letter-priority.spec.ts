import { expect } from "@playwright/test";
import {
  getLettersWithRetry,
  isGetLettersResponse,
} from "tests/helpers/generate-fetch-test-data";
import { test } from "tests/helpers/letter-list-fixture";

test("GET /letters returns more urgent letters first", async ({
  apiGatewayBaseUrl,
  letterQueue,
  request,
}) => {
  // Queue the less urgent letter first so priority order differs from FIFO.
  const lessUrgent = await letterQueue.seedLetter(10);
  const moreUrgent = await letterQueue.seedLetter(9);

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
  expect(responseBody.data.map(({ id }) => id)).toEqual([
    moreUrgent.id,
    lessUrgent.id,
  ]);
});
