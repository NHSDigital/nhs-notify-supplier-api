import {
  CloudWatchClient,
  DescribeAlarmsCommand,
  PutMetricAlarmCommand,
} from "@aws-sdk/client-cloudwatch";
import ensureSupplierAlarms from "../handler/supplier-alarms";

describe("ensureSupplierAlarms", () => {
  it("creates only missing supplier alarms and preserves existing ones", async () => {
    const cloudWatchClient = new CloudWatchClient({ region: "eu-west-2" });
    const send = jest.spyOn(cloudWatchClient, "send");
    send.mockResolvedValueOnce({
      $metadata: {},
      MetricAlarms: [{ AlarmName: "test-accessible-a" }],
    });
    send.mockResolvedValueOnce({ $metadata: {} });

    await ensureSupplierAlarms(
      {
        cloudWatchClient,
        env: {
          ALARM_NAME_PREFIX: "test-accessible-",
          AWS_LAMBDA_FUNCTION_NAME: "test-function",
        },
      },
      ["a", "b"],
    );

    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][0]).toBeInstanceOf(DescribeAlarmsCommand);
    expect(send.mock.calls[1][0]).toBeInstanceOf(PutMetricAlarmCommand);
    expect(send.mock.calls[1][0].input).toEqual(
      expect.objectContaining({
        AlarmName: "test-accessible-b",
        Namespace: "test-function",
        MetricName: "AccessibleSupplierBreachTotal",
        Dimensions: [{ Name: "SupplierId", Value: "b" }],
        ComparisonOperator: "GreaterThanThreshold",
        Threshold: 0,
        TreatMissingData: "ignore",
        ActionsEnabled: false,
        Period: 300,
        EvaluationPeriods: 1,
      }),
    );
  });

  it("surfaces CloudWatch errors", async () => {
    const cloudWatchClient = new CloudWatchClient({ region: "eu-west-2" });
    jest
      .spyOn(cloudWatchClient, "send")
      .mockRejectedValueOnce(new Error("unavailable"));
    await expect(
      ensureSupplierAlarms(
        {
          cloudWatchClient,
          env: {
            ALARM_NAME_PREFIX: "test-",
            AWS_LAMBDA_FUNCTION_NAME: "function",
          },
        },
        ["a"],
      ),
    ).rejects.toThrow("unavailable");
  });
});
