import {
  CloudWatchClient,
  DescribeAlarmsCommand,
  type MetricAlarm,
  PutMetricAlarmCommand,
} from "@aws-sdk/client-cloudwatch";

type AlarmDeps = {
  cloudWatchClient: CloudWatchClient;
  env: { ALARM_NAME_PREFIX: string; AWS_LAMBDA_FUNCTION_NAME: string };
};

const metricName = "AccessibleSupplierBreachTotal";

function isMatchingAlarm(
  alarm: MetricAlarm,
  supplierId: string,
  namespace: string,
): boolean {
  return (
    alarm.Namespace === namespace &&
    alarm.MetricName === metricName &&
    alarm.Dimensions?.length === 1 &&
    alarm.Dimensions[0].Name === "SupplierId" &&
    alarm.Dimensions[0].Value === supplierId &&
    alarm.Statistic === "Maximum" &&
    alarm.Period === 300 &&
    alarm.EvaluationPeriods === 1 &&
    (alarm.DatapointsToAlarm === undefined || alarm.DatapointsToAlarm === 1) &&
    alarm.Threshold === 0 &&
    alarm.ComparisonOperator === "GreaterThanThreshold" &&
    alarm.TreatMissingData === "ignore" &&
    (alarm.Unit === undefined || alarm.Unit === "Count") &&
    !alarm.Metrics &&
    !alarm.ThresholdMetricId
  );
}

function getAlarmNames(prefix: string, supplierIds: string[]) {
  return [...new Set(supplierIds)].map((supplierId) => {
    const name = `${prefix}${supplierId}`;
    if (
      !supplierId.trim() ||
      supplierId !== supplierId.trim() ||
      name.length > 255 ||
      [...name].some((character) => {
        const code = character.codePointAt(0)!;
        return code < 32 || code > 126;
      })
    ) {
      throw new Error(
        `Invalid accessible alarm name for supplier: ${supplierId}`,
      );
    }
    return { name, supplierId };
  });
}

async function findExistingAlarms(
  deps: AlarmDeps,
  alarms: { name: string; supplierId: string }[],
): Promise<Map<string, MetricAlarm>> {
  const existing = new Map<string, MetricAlarm>();
  for (let index = 0; index < alarms.length; index += 100) {
    const batch = alarms.slice(index, index + 100);
    let nextToken: string | undefined;
    do {
      const result = await deps.cloudWatchClient.send(
        new DescribeAlarmsCommand({
          AlarmNames: batch.map(({ name }) => name),
          AlarmTypes: ["MetricAlarm", "CompositeAlarm", "LogAlarm"],
          NextToken: nextToken,
        }),
      );
      const conflict = result.CompositeAlarms?.[0] ?? result.LogAlarms?.[0];
      if (conflict) {
        throw new Error(`Conflicting accessible alarm: ${conflict.AlarmName}`);
      }
      for (const alarm of result.MetricAlarms ?? []) {
        if (!alarm.AlarmName) {
          throw new Error("CloudWatch returned a metric alarm without a name");
        }
        existing.set(alarm.AlarmName, alarm);
      }
      nextToken = result.NextToken;
    } while (nextToken);
  }
  return existing;
}

export default async function ensureSupplierAlarms(
  deps: AlarmDeps,
  supplierIds: string[],
): Promise<void> {
  const alarms = getAlarmNames(deps.env.ALARM_NAME_PREFIX, supplierIds);
  const existing = await findExistingAlarms(deps, alarms);
  for (const { name, supplierId } of alarms) {
    const alarm = existing.get(name);
    if (
      alarm &&
      !isMatchingAlarm(alarm, supplierId, deps.env.AWS_LAMBDA_FUNCTION_NAME)
    ) {
      throw new Error(`Conflicting accessible alarm: ${name}`);
    }
  }

  for (const { name, supplierId } of alarms) {
    if (!existing.has(name)) {
      await deps.cloudWatchClient.send(
        new PutMetricAlarmCommand({
          AlarmName: name,
          AlarmDescription:
            "RELIABILITY: Accessible letters have breached the SLA",
          Namespace: deps.env.AWS_LAMBDA_FUNCTION_NAME,
          MetricName: metricName,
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
