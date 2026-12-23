import { runAthenaQuery } from "@internal/letter-sla-breaches-common";
import { Unit } from "aws-embedded-metrics";
import { buildEMFObject } from "@internal/helpers";
import { type Deps } from "./deps";
import buildAccessibleBreachesQuery from "./accessible-breaches-query";
import LogRefs from "../log-references";

export type PopulateAccessibleBreachesEvent = {
  date: string;
};

export default function createHandler(deps: Deps) {
  return async (event: PopulateAccessibleBreachesEvent): Promise<void> => {
    const now = new Date(event.date);

    const sql = buildAccessibleBreachesQuery(
      deps.env.EVENT_CACHE_TABLE_NAME,
      deps.env.SUBSCRIPTION_TABLE_NAME,
      deps.env.LETTER_VARIANTS_TABLE_NAME,
      now,
      deps.env.ACCESSIBLE_SLA_DAYS,
    );

    const rows = await runAthenaQuery(deps, sql);

    // Calculate and log total for the benefit of the alarm - that way the alarm will clear when the breaches query returns
    // no rows.
    const totalBreaches = rows
      .map((row) => Number(row.breach_count!))
      .reduce((a, b) => a + b, 0);

    deps.logger.info({
      ...buildEMFObject(
        "",
        {},
        {
          key: "AccessibleBreachTotal",
          value: totalBreaches,
          unit: Unit.Count,
        },
      ),
      logRef: LogRefs.BREACH_TOTAL_METRIC.code,
    });

    for (const row of rows) {
      const emfObject = buildEMFObject(
        "",
        {
          SupplierId: row.supplierid || "unknown",
          ClientId: row.clientid || "unknown",
          CampaignId: row.campaignid || "unknown",
        },
        {
          key: "AccessibleBreachCount",
          value: Number(row.breach_count!),
          unit: Unit.Count,
        },
      );
      deps.logger.info({
        ...emfObject,
        logRef: LogRefs.BREACH_COUNT_METRIC.code,
      });
    }
  };
}
