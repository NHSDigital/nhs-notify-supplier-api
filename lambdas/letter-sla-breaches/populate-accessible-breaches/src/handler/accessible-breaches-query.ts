import { type AthenaQuery } from "@internal/letter-sla-breaches-common";

export default function buildAccessibleBreachesQuery(
  eventsTableName: string,
  subscriptionTableName: string,
  letterVariantsTableName: string,
  now: Date,
  slaCalendarDays: number,
): AthenaQuery {
  const slaCutOff = new Date(
    now.getTime() - slaCalendarDays * 24 * 60 * 60 * 1000,
  );
  const nowIso = now.toISOString();

  return {
    queryString: `WITH parameters AS (
    SELECT from_iso8601_timestamp(?) AS sla_cutoff, from_iso8601_timestamp(?) AS evaluation_time
),
accessible_letters AS (
    SELECT DISTINCT json_extract_scalar(message, '$.data.domainId') AS domainid
    FROM ${subscriptionTableName}
    WHERE json_extract_scalar(message, '$.type') LIKE 'uk.nhs.notify.letter-rendering.letter-request.prepared.%'
    AND json_extract_scalar(message, '$.data.letterVariantId') IN (
        SELECT id FROM ${letterVariantsTableName} WHERE volumegroupid = 'accessible'
    )
),
letter_events AS (
    SELECT domainid, supplierid, specificationid, status, campaignid, clientid, from_iso8601_timestamp(time) AS event_time
    FROM ${eventsTableName}
    WHERE __year <= '${nowIso.slice(0, 4)}'
    AND from_iso8601_timestamp(time) <= (SELECT evaluation_time FROM parameters)
),
allocated_letters AS (
    SELECT domainid, supplierid, specificationid, campaignid, clientid
    FROM letter_events
    WHERE status = 'PENDING'
    AND domainid IN (SELECT domainid FROM accessible_letters)
    GROUP BY domainid, supplierid, specificationid, campaignid, clientid
    HAVING min(event_time) < (SELECT sla_cutoff FROM parameters)
),
completed_letters AS (
    SELECT domainid
    FROM letter_events
    WHERE status IN ('REJECTED', 'FAILED', 'CANCELLED', 'FORWARDED', 'DISPATCHED', 'RETURNED', 'DELIVERED')
    GROUP BY domainid
)
SELECT supplierid, campaignid, clientid, count(*) AS breach_count, 'detail' AS row_type
FROM allocated_letters allocated
WHERE NOT EXISTS (SELECT 1 FROM completed_letters completed WHERE completed.domainid = allocated.domainid)
GROUP BY supplierid, campaignid, clientid
UNION ALL
SELECT DISTINCT supplierid, NULL AS campaignid, NULL AS clientid, 0 AS breach_count, 'supplier' AS row_type
FROM allocated_letters`,
    executionParameters: [slaCutOff.toISOString(), nowIso],
  };
}
