import { AthenaClient } from "@aws-sdk/client-athena";
import { CloudWatchClient } from "@aws-sdk/client-cloudwatch";
import { runAthenaQuery } from "@internal/letter-sla-breaches-common";
import pino from "pino";
import createHandler from "../handler/populate-accessible-breaches";
import { type Deps } from "../handler/deps";
import ensureSupplierAlarms from "../handler/supplier-alarms";

jest.mock("@internal/letter-sla-breaches-common", () => ({
  ...jest.requireActual("@internal/letter-sla-breaches-common"),
  runAthenaQuery: jest.fn(),
}));
jest.mock("../handler/supplier-alarms");

function makeDeps(): Deps {
  return {
    athenaClient: new AthenaClient({ region: "eu-west-2" }),
    cloudWatchClient: new CloudWatchClient({ region: "eu-west-2" }),
    logger: pino({ enabled: false }),
    env: {
      ATHENA_WORKGROUP: "workgroup",
      ATHENA_DATABASE: "database",
      EVENT_CACHE_TABLE_NAME: "events",
      SUBSCRIPTION_TABLE_NAME: "subscriptions",
      LETTER_VARIANTS_TABLE_NAME: "variants",
      SUPPLIER_TABLE_NAME: "suppliers",
      ACCESSIBLE_SLA_DAYS: 7,
      ALARM_NAME_PREFIX: "test-accessible-",
      AWS_LAMBDA_FUNCTION_NAME: "test-function",
    },
  };
}

describe("populateAccessibleBreaches", () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  it("publishes supplier totals and zeros alongside detailed metrics", async () => {
    const deps = makeDeps();
    const log = jest.spyOn(deps.logger, "info");
    jest
      .mocked(runAthenaQuery)
      .mockResolvedValueOnce([
        {
          supplierid: "a",
          row_type: "detail",
          clientid: "c",
          campaignid: "x",
          breach_count: "2",
        },
        {
          supplierid: "a",
          row_type: "detail",
          clientid: "c",
          campaignid: "y",
          breach_count: "1",
        },
        {
          supplierid: "b",
          row_type: "detail",
          clientid: "d",
          campaignid: "z",
          breach_count: "1",
        },
        { supplierid: "former", row_type: "supplier", breach_count: "0" },
      ])
      .mockResolvedValueOnce([
        { supplierid: "a" },
        { supplierid: "b" },
        { supplierid: "cleared" },
      ]);

    await createHandler(deps)({ date: "2026-03-30T07:00:00Z" });

    expect(runAthenaQuery).toHaveBeenNthCalledWith(2, deps, {
      queryString: "SELECT DISTINCT id AS supplierid FROM suppliers",
    });
    expect(ensureSupplierAlarms).toHaveBeenCalledWith(deps, [
      "a",
      "b",
      "cleared",
    ]);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ AccessibleBreachTotal: 4 }),
    );
    for (const [supplier, count] of [
      ["a", 3],
      ["b", 1],
      ["cleared", 0],
      ["former", 0],
    ]) {
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({
          SupplierId: supplier,
          AccessibleSupplierBreachTotal: count,
          _aws: expect.objectContaining({
            CloudWatchMetrics: [
              expect.objectContaining({
                Dimensions: [["SupplierId"]],
                Metrics: [
                  expect.objectContaining({
                    Name: "AccessibleSupplierBreachTotal",
                  }),
                ],
              }),
            ],
          }),
        }),
      );
    }
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        SupplierId: "a",
        ClientId: "c",
        CampaignId: "x",
        AccessibleBreachCount: 2,
      }),
    );
  });

  it("does not publish a zero when supplier configuration is empty", async () => {
    const deps = makeDeps();
    const log = jest.spyOn(deps.logger, "info");
    jest
      .mocked(runAthenaQuery)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    await expect(
      createHandler(deps)({ date: "2026-03-30T07:00:00Z" }),
    ).rejects.toThrow("Supplier configuration returned no suppliers");
    expect(log).not.toHaveBeenCalled();
  });

  it("publishes zero for a supplier on the evaluation after its breach clears", async () => {
    const deps = makeDeps();
    const log = jest.spyOn(deps.logger, "info");
    jest
      .mocked(runAthenaQuery)
      .mockResolvedValueOnce([
        {
          supplierid: "a",
          row_type: "detail",
          breach_count: "1",
          clientid: "c",
          campaignid: "x",
        },
      ])
      .mockResolvedValueOnce([{ supplierid: "a" }])
      .mockResolvedValueOnce([
        { supplierid: "a", row_type: "supplier", breach_count: "0" },
      ])
      .mockResolvedValueOnce([{ supplierid: "a" }]);
    const handler = createHandler(deps);

    await handler({ date: "2026-03-30T07:00:00Z" });
    await handler({ date: "2026-03-31T07:00:00Z" });

    const supplierMetrics = log.mock.calls
      .map(([entry]) => entry)
      .filter(
        (entry) =>
          typeof entry === "object" &&
          entry !== null &&
          "AccessibleSupplierBreachTotal" in entry,
      );
    expect(supplierMetrics).toEqual([
      expect.objectContaining({
        SupplierId: "a",
        AccessibleSupplierBreachTotal: 1,
      }),
      expect.objectContaining({
        SupplierId: "a",
        AccessibleSupplierBreachTotal: 0,
      }),
    ]);
  });

  it("rejects malformed breach data instead of publishing misleading metrics", async () => {
    const deps = makeDeps();
    const log = jest.spyOn(deps.logger, "info");
    jest
      .mocked(runAthenaQuery)
      .mockResolvedValueOnce([
        { supplierid: "a", row_type: "detail", breach_count: "invalid" },
      ])
      .mockResolvedValueOnce([{ supplierid: "a" }]);

    await expect(
      createHandler(deps)({ date: "2026-03-30T07:00:00Z" }),
    ).rejects.toThrow("Invalid accessible breach count");
    expect(log).not.toHaveBeenCalled();
  });

  it("rejects suppliers without IDs before publishing metrics", async () => {
    const deps = makeDeps();
    const log = jest.spyOn(deps.logger, "info");
    jest
      .mocked(runAthenaQuery)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ supplierid: " " }]);
    await expect(
      createHandler(deps)({ date: "2026-03-30T07:00:00Z" }),
    ).rejects.toThrow("Supplier configuration contains a missing supplier ID");
    expect(ensureSupplierAlarms).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it.each([
    [
      { supplierid: " " },
      "Accessible breach query returned a missing supplier ID",
    ],
    [
      { supplierid: "a", row_type: "unexpected" },
      "Unexpected accessible breach row type",
    ],
    [
      { supplierid: "a", row_type: "detail" },
      "Invalid accessible breach count",
    ],
    [
      { supplierid: "a", row_type: "detail", breach_count: "0" },
      "Invalid accessible breach count",
    ],
    [
      { supplierid: "a", row_type: "detail", breach_count: "1.5" },
      "Invalid accessible breach count",
    ],
  ])("rejects invalid query rows: %p", async (row, error) => {
    const deps = makeDeps();
    const log = jest.spyOn(deps.logger, "info");
    jest
      .mocked(runAthenaQuery)
      .mockResolvedValueOnce([row])
      .mockResolvedValueOnce([{ supplierid: "a" }]);
    await expect(
      createHandler(deps)({ date: "2026-03-30T07:00:00Z" }),
    ).rejects.toThrow(error);
    expect(ensureSupplierAlarms).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("publishes historical supplier metrics with unknown missing dimensions", async () => {
    const deps = makeDeps();
    const log = jest.spyOn(deps.logger, "info");
    jest
      .mocked(runAthenaQuery)
      .mockResolvedValueOnce([
        { supplierid: "former", row_type: "detail", breach_count: "1" },
      ])
      .mockResolvedValueOnce([{ supplierid: "a" }]);
    await createHandler(deps)({ date: "2026-03-30T07:00:00Z" });
    expect(ensureSupplierAlarms).toHaveBeenCalledWith(deps, ["a"]);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        SupplierId: "former",
        ClientId: "unknown",
        CampaignId: "unknown",
        AccessibleBreachCount: 1,
      }),
    );
  });

  it("fails without publishing metrics if alarm creation fails", async () => {
    const deps = makeDeps();
    const log = jest.spyOn(deps.logger, "info");
    jest
      .mocked(runAthenaQuery)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ supplierid: "a" }]);
    jest
      .mocked(ensureSupplierAlarms)
      .mockRejectedValueOnce(new Error("CloudWatch unavailable"));

    await expect(
      createHandler(deps)({ date: "2026-03-30T07:00:00Z" }),
    ).rejects.toThrow("CloudWatch unavailable");
    expect(log).not.toHaveBeenCalled();
  });
});
