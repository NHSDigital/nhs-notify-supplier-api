import { runAthenaQuery } from "@internal/letter-sla-breaches-common";
import { Unit } from "aws-embedded-metrics";
import { buildEMFObject } from "@internal/helpers";
import { type Deps } from "./deps";
import buildAccessibleBreachesQuery from "./accessible-breaches-query";
import LogRefs from "../log-references";
import ensureSupplierAlarms from "./supplier-alarms";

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
    const suppliers = await runAthenaQuery(deps, {
      queryString: `SELECT DISTINCT id AS supplierid FROM ${deps.env.SUPPLIER_TABLE_NAME}`,
    });
    if (suppliers.length === 0) {
      throw new Error("Supplier configuration returned no suppliers");
    }

    const totalsBySupplier = new Map<string, number>();
    for (const { supplierid } of suppliers) {
      if (!supplierid?.trim()) {
        throw new Error(
          "Supplier configuration contains a missing supplier ID",
        );
      }
      totalsBySupplier.set(supplierid, 0);
    }
    const detailRows = rows.filter((row) => {
      if (!row.supplierid?.trim()) {
        throw new Error(
          "Accessible breach query returned a missing supplier ID",
        );
      }
      if (row.row_type !== "supplier" && row.row_type !== "detail") {
        throw new Error(
          `Unexpected accessible breach row type: ${row.row_type}`,
        );
      }
      if (!totalsBySupplier.has(row.supplierid)) {
        totalsBySupplier.set(row.supplierid, 0);
      }
      if (row.row_type === "supplier") {
        return false;
      }
      const count = Number(row.breach_count);
      if (
        !row.breach_count?.trim() ||
        !Number.isSafeInteger(count) ||
        count <= 0
      ) {
        throw new Error(`Invalid accessible breach count: ${row.breach_count}`);
      }
      totalsBySupplier.set(
        row.supplierid,
        (totalsBySupplier.get(row.supplierid) ?? 0) + count,
      );
      return true;
    });

    await ensureSupplierAlarms(
      deps,
      suppliers.map((supplier) => {
        if (!supplier.supplierid?.trim()) {
          throw new Error(
            "Supplier configuration contains a missing supplier ID",
          );
        }
        return supplier.supplierid;
      }),
    );

    // Calculate and log total for the benefit of the alarm - that way the alarm will clear when the breaches query returns
    // no rows.
    const totalBreaches = [...totalsBySupplier.values()].reduce(
      (a, b) => a + b,
      0,
    );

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

    for (const [supplierId, count] of totalsBySupplier) {
      deps.logger.info({
        ...buildEMFObject(
          "",
          { SupplierId: supplierId },
          {
            key: "AccessibleSupplierBreachTotal",
            value: count,
            unit: Unit.Count,
          },
        ),
        logRef: LogRefs.SUPPLIER_BREACH_METRIC.code,
      });
    }

    for (const row of detailRows) {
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
