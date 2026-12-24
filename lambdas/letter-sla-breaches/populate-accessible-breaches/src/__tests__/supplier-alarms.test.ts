import {
  CloudWatchClient,
  DescribeAlarmsCommand,
  type MetricAlarm,
  PutMetricAlarmCommand,
} from "@aws-sdk/client-cloudwatch";
import ensureSupplierAlarms from "../handler/supplier-alarms";

const env = {
  ALARM_NAME_PREFIX: "test-accessible-",
  AWS_LAMBDA_FUNCTION_NAME: "test-function",
};

function setup() {
  const cloudWatchClient = new CloudWatchClient({ region: "eu-west-2" });
  const send = jest.spyOn(cloudWatchClient, "send") as jest.Mock;
  return { deps: { cloudWatchClient, env }, send };
}

function matchingAlarm(supplierId: string): MetricAlarm {
  return {
    AlarmName: `test-accessible-${supplierId}`,
    Namespace: "test-function",
    MetricName: "AccessibleSupplierBreachTotal",
    Dimensions: [{ Name: "SupplierId", Value: supplierId }],
    Statistic: "Maximum",
    Period: 300,
    EvaluationPeriods: 1,
    Threshold: 0,
    ComparisonOperator: "GreaterThanThreshold",
    TreatMissingData: "ignore",
  };
}

describe("ensureSupplierAlarms", () => {
  it("creates missing alarms and preserves existing alarms and their actions", async () => {
    const { deps, send } = setup();
    send.mockResolvedValueOnce({
      MetricAlarms: [
        {
          ...matchingAlarm("a"),
          ActionsEnabled: true,
          AlarmActions: ["existing-notification"],
          DatapointsToAlarm: 1,
          Unit: "Count",
        },
      ],
    });
    send.mockResolvedValueOnce({});

    await ensureSupplierAlarms(deps, ["a", "b", "b"]);

    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][0]).toBeInstanceOf(DescribeAlarmsCommand);
    expect(send.mock.calls[0][0].input).toEqual({
      AlarmNames: ["test-accessible-a", "test-accessible-b"],
      AlarmTypes: ["MetricAlarm", "CompositeAlarm", "LogAlarm"],
    });
    expect(send.mock.calls[1][0]).toBeInstanceOf(PutMetricAlarmCommand);
    expect(send.mock.calls[1][0].input).toEqual({
      AlarmName: "test-accessible-b",
      AlarmDescription: "RELIABILITY: Accessible letters have breached the SLA",
      Namespace: "test-function",
      MetricName: "AccessibleSupplierBreachTotal",
      Dimensions: [{ Name: "SupplierId", Value: "b" }],
      Statistic: "Maximum",
      Period: 300,
      EvaluationPeriods: 1,
      ComparisonOperator: "GreaterThanThreshold",
      Threshold: 0,
      TreatMissingData: "ignore",
      ActionsEnabled: false,
    });
  });

  it("does not recreate existing alarms on later evaluations", async () => {
    const { deps, send } = setup();
    send.mockResolvedValue({ MetricAlarms: [matchingAlarm("a")] });
    await ensureSupplierAlarms(deps, ["a"]);
    await ensureSupplierAlarms(deps, ["a"]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(
      send.mock.calls.every(
        ([command]) => command instanceof DescribeAlarmsCommand,
      ),
    ).toBe(true);
  });

  it("reads every page before deciding which alarms to create", async () => {
    const { deps, send } = setup();
    send
      .mockResolvedValueOnce({
        MetricAlarms: [matchingAlarm("a")],
        NextToken: "next",
      })
      .mockResolvedValueOnce({ MetricAlarms: [matchingAlarm("b")] });
    await ensureSupplierAlarms(deps, ["a", "b"]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0].input.NextToken).toBe("next");
  });

  it("batches supplier names without deleting alarms for removed suppliers", async () => {
    const { deps, send } = setup();
    const supplierIds = Array.from(
      { length: 101 },
      (_, index) => `supplier-${index}`,
    );
    send.mockResolvedValueOnce({
      MetricAlarms: supplierIds.slice(0, 100).map((id) => matchingAlarm(id)),
    });
    send.mockResolvedValueOnce({
      MetricAlarms: [matchingAlarm(supplierIds[100])],
    });
    await ensureSupplierAlarms(deps, supplierIds);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][0].input.AlarmNames).toHaveLength(100);
    expect(send.mock.calls[1][0].input.AlarmNames).toEqual([
      "test-accessible-supplier-100",
    ]);
    await ensureSupplierAlarms(deps, []);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["namespace", { Namespace: "other" }],
    ["metric", { MetricName: "other" }],
    ["missing dimensions", { Dimensions: undefined }],
    [
      "multiple dimensions",
      {
        Dimensions: [
          { Name: "SupplierId", Value: "a" },
          { Name: "Other", Value: "x" },
        ],
      },
    ],
    ["dimension name", { Dimensions: [{ Name: "Other", Value: "a" }] }],
    [
      "dimension value",
      { Dimensions: [{ Name: "SupplierId", Value: "other" }] },
    ],
    ["statistic", { Statistic: "Sum" }],
    ["period", { Period: 60 }],
    ["evaluation periods", { EvaluationPeriods: 2 }],
    ["datapoints to alarm", { DatapointsToAlarm: 2 }],
    ["threshold", { Threshold: 1 }],
    ["comparison", { ComparisonOperator: "LessThanThreshold" }],
    ["missing-data policy", { TreatMissingData: "breaching" }],
    ["unit", { Unit: "Seconds" }],
    ["metric math", { Metrics: [] }],
    ["threshold metric", { ThresholdMetricId: "other" }],
  ])(
    "rejects a conflicting existing %s without creating alarms",
    async (_, changes) => {
      const { deps, send } = setup();
      send.mockResolvedValueOnce({
        MetricAlarms: [{ ...matchingAlarm("a"), ...changes }],
      });
      await expect(ensureSupplierAlarms(deps, ["b", "a"])).rejects.toThrow(
        "Conflicting accessible alarm: test-accessible-a",
      );
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["CompositeAlarms", "LogAlarms"])(
    "rejects conflicting %s without overwriting it",
    async (alarmType) => {
      const { deps, send } = setup();
      send.mockResolvedValueOnce({
        [alarmType]: [{ AlarmName: "test-accessible-a" }],
      });
      await expect(ensureSupplierAlarms(deps, ["a"])).rejects.toThrow(
        "Conflicting accessible alarm: test-accessible-a",
      );
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it("rejects an unnamed metric alarm instead of assuming it is absent", async () => {
    const { deps, send } = setup();
    send.mockResolvedValueOnce({ MetricAlarms: [{}] });
    await expect(ensureSupplierAlarms(deps, ["a"])).rejects.toThrow(
      "CloudWatch returned a metric alarm without a name",
    );
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(["", " ", " a", "a ", "a\nb", "á", "a".repeat(256)])(
    "rejects invalid supplier IDs before calling CloudWatch",
    async (supplierId) => {
      const { deps, send } = setup();
      await expect(ensureSupplierAlarms(deps, [supplierId])).rejects.toThrow(
        "Invalid accessible alarm name",
      );
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("surfaces errors while describing alarms", async () => {
    const { deps, send } = setup();
    send.mockRejectedValueOnce(new Error("unavailable"));
    await expect(ensureSupplierAlarms(deps, ["a"])).rejects.toThrow(
      "unavailable",
    );
  });

  it("surfaces errors while creating alarms", async () => {
    const { deps, send } = setup();
    send
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error("creation failed"));
    await expect(ensureSupplierAlarms(deps, ["a"])).rejects.toThrow(
      "creation failed",
    );
  });
});
