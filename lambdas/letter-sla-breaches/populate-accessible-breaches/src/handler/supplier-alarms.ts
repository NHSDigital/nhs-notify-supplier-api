import {
  CloudWatchClient,
  DescribeAlarmsCommand,
  PutMetricAlarmCommand,
} from "@aws-sdk/client-cloudwatch";

type AlarmDeps = {
  cloudWatchClient: CloudWatchClient;
  env: { ALARM_NAME_PREFIX: string; AWS_LAMBDA_FUNCTION_NAME: string };
};

export default async function ensureSupplierAlarms(
  deps: AlarmDeps,
  supplierIds: string[],
): Promise<void> {
  const alarms = supplierIds.map((supplierId) => {
    const name = `${deps.env.ALARM_NAME_PREFIX}${supplierId}`;
    if (name.length > 255 || /[\u0000-\u001f\u007f]/.test(name)) {
      throw new Error(
        `Invalid accessible alarm name for supplier: ${supplierId}`,
      );
    }
    return { name, supplierId };
  });

  for (let index = 0; index < alarms.length; index += 100) {
    const batch = alarms.slice(index, index + 100);
    const result = await deps.cloudWatchClient.send(
      new DescribeAlarmsCommand({ AlarmNames: batch.map(({ name }) => name) }),
    );
    const existing = new Set(
      [...(result.MetricAlarms ?? []), ...(result.CompositeAlarms ?? [])].map(
        (alarm) => alarm.AlarmName,
      ),
    );
    for (const { name, supplierId } of batch) {
      if (!existing.has(name)) {
        await deps.cloudWatchClient.send(
          new PutMetricAlarmCommand({
            AlarmName: name,
            AlarmDescription:
              "RELIABILITY: Accessible letters have breached the SLA",
            Namespace: deps.env.AWS_LAMBDA_FUNCTION_NAME,
            MetricName: "AccessibleSupplierBreachTotal",
            Dimensions: [{ Name: "SupplierId", Value: supplierId }],
            Statistic: "Maximum",
            Period: 300,
            EvaluationPeriods: 1,
            Threshold: 0,
            ComparisonOperator: "GreaterThanThreshold",
            TreatMissingData: "ignore",
            ActionsEnabled: false,
          }),
        );
      }
    }
  }
}
