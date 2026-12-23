import { QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { releaseTestLetters } from "tests/helpers/letter-cleanup-helper";
import { logger } from "tests/helpers/pino-logger";

jest.mock("tests/helpers/pino-logger", () => ({
  logger: { warn: jest.fn() },
}));

type LetterCommand = QueryCommand | UpdateCommand;
const mockSend = jest.fn<Promise<unknown>, [LetterCommand]>();

jest.mock("@aws-sdk/lib-dynamodb", () => ({
  ...jest.requireActual<typeof import("@aws-sdk/lib-dynamodb")>(
    "@aws-sdk/lib-dynamodb",
  ),
  DynamoDBDocumentClient: {
    from: () => ({
      send: (command: LetterCommand) => mockSend(command),
    }),
  },
}));

afterEach(() => {
  mockSend.mockReset();
  jest.mocked(logger.warn).mockClear();
  jest.useRealTimers();
});

test("waits for a letter to be created, then accepts it only while PENDING", async () => {
  jest.useFakeTimers();
  mockSend
    .mockResolvedValueOnce({ Items: [] })
    .mockResolvedValueOnce({
      Items: [{ supplierId: "supplier4", status: "PENDING" }],
    })
    .mockResolvedValueOnce({});

  const released = releaseTestLetters(["letter-1"]);
  await jest.advanceTimersByTimeAsync(2000);
  await released;

  expect(mockSend.mock.calls.map(([command]) => command.constructor)).toEqual([
    QueryCommand,
    QueryCommand,
    UpdateCommand,
  ]);
  expect(mockSend.mock.calls[2][0].input).toMatchObject({
    Key: { id: "letter-1", supplierId: "supplier4" },
    ConditionExpression: "#status = :pending",
    ExpressionAttributeValues: expect.objectContaining({
      ":accepted": "ACCEPTED",
      ":supplierStatus": "supplier4#ACCEPTED",
    }),
  });
});

test("leaves letters that are no longer PENDING unchanged", async () => {
  mockSend.mockResolvedValueOnce({
    Items: [{ supplierId: "supplier1", status: "ACCEPTED" }],
  });

  await releaseTestLetters(["letter-1"]);

  expect(mockSend).toHaveBeenCalledTimes(1);
});

test("never throws when a letter is missing or the update fails", async () => {
  jest.useFakeTimers();
  const conflict = new Error("Status changed");
  conflict.name = "ConditionalCheckFailedException";
  mockSend.mockImplementation(async (command) => {
    if (command instanceof UpdateCommand) {
      throw command.input.Key?.id === "conflict"
        ? conflict
        : new Error("DynamoDB failed");
    }
    return command.input.ExpressionAttributeValues?.[":id"] === "missing"
      ? { Items: [] }
      : { Items: [{ supplierId: "supplier1", status: "PENDING" }] };
  });

  const released = releaseTestLetters(["missing", "conflict", "failed"], 4000);
  await jest.advanceTimersByTimeAsync(4000);

  await expect(released).resolves.toBeUndefined();
  expect(logger.warn).toHaveBeenCalledWith(
    "Clean-up: letter missing was not found",
  );
  expect(logger.warn).toHaveBeenCalledWith(
    expect.objectContaining({ error: expect.any(Error) }),
    "Clean-up: could not release letter failed",
  );
  expect(logger.warn).toHaveBeenCalledTimes(2);
});
