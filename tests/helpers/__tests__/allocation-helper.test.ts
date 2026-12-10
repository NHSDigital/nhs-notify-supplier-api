import { GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import {
  getOrSeedLetterDailyAllocationFromDb,
  getOrSeedOverallAllocationFromDb,
  updateSupplierAllocation,
  updateSupplierDailyAllocation,
  updateSupplierOverallAllocation,
  updateVolumeGroupData,
} from "tests/helpers/allocation-helper";

jest.mock("tests/helpers/aws-cloudwatch-helper");
jest.mock("tests/helpers/pino-logger");

type QuotaCommand = GetCommand | PutCommand | UpdateCommand;
const mockSend = jest.fn<Promise<unknown>, [QuotaCommand]>();

jest.mock("@aws-sdk/lib-dynamodb", () => ({
  ...jest.requireActual<typeof import("@aws-sdk/lib-dynamodb")>(
    "@aws-sdk/lib-dynamodb",
  ),
  DynamoDBDocumentClient: {
    from: () => ({
      send: (command: QuotaCommand) => mockSend(command),
    }),
  },
}));

afterEach(() => {
  mockSend.mockReset();
});

test.each([
  ["daily", () => getOrSeedLetterDailyAllocationFromDb({}, "2026-01-01")],
  ["overall", () => getOrSeedOverallAllocationFromDb({}, "test-volume-group")],
] as const)(
  "reads the winning %s quota row after a seed conflict",
  async (_, getOrSeed) => {
    const winningRow = { allocations: { supplier1: 3 } };
    const conflict = new Error("Another writer inserted the quota");
    conflict.name = "ConditionalCheckFailedException";
    mockSend
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(conflict)
      .mockResolvedValueOnce({ Item: winningRow });

    await expect(getOrSeed()).resolves.toEqual(winningRow);
    expect(mockSend.mock.calls.map(([command]) => command.constructor)).toEqual(
      [GetCommand, PutCommand, GetCommand],
    );

    expect(mockSend.mock.calls[0][0].input).toMatchObject({
      ConsistentRead: true,
    });
    expect(mockSend.mock.calls[2][0].input).toMatchObject({
      ConsistentRead: true,
    });
  },
);

test("captures the previous percentage and guards its restoration", async () => {
  mockSend.mockResolvedValue({ Attributes: { allocationPercentage: 80 } });
  await expect(updateSupplierAllocation("supplier1", "vg", 50)).resolves.toBe(
    80,
  );
  await updateSupplierAllocation("supplier1", "vg", 80, 50);
  expect(mockSend.mock.calls[1][0].input).toMatchObject({
    ConditionExpression: expect.stringContaining(
      "allocationPercentage = :expectedAllocation",
    ),
    ExpressionAttributeValues: expect.objectContaining({
      ":expectedAllocation": 50,
    }),
  });
});

test("restores a previously absent volume-group date by removing it", async () => {
  mockSend.mockResolvedValue({ Attributes: {} });
  await expect(
    updateVolumeGroupData("vg", "2026-01-01", "endDate"),
  ).resolves.toBeUndefined();
  await updateVolumeGroupData("vg", undefined, "endDate", "2026-01-01");
  expect(mockSend.mock.calls[1][0].input).toMatchObject({
    UpdateExpression: expect.stringContaining("REMOVE #field"),
    ConditionExpression: expect.stringContaining("#field = :expected"),
  });
});

test("does not try to seed after a quota read fails", async () => {
  const error = new Error("DynamoDB read failed");
  mockSend.mockRejectedValueOnce(error);

  await expect(getOrSeedLetterDailyAllocationFromDb({})).rejects.toBe(error);
  expect(mockSend).toHaveBeenCalledTimes(1);
});

test.each([
  ["daily", () => updateSupplierDailyAllocation("supplier3", 0, "2026-01-01")],
  ["overall", () => updateSupplierOverallAllocation("supplier3", 900, "vg1")],
] as const)(
  "returns the %s count actually replaced by the setup write",
  async (_, update) => {
    mockSend.mockResolvedValueOnce({
      Attributes: { allocations: { supplier3: 12 } },
    });
    await expect(update()).resolves.toBe(12);
    expect(mockSend.mock.calls[0][0].input).toMatchObject({
      ReturnValues: "UPDATED_OLD",
    });
  },
);
