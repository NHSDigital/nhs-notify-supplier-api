import {
  type AthenaQuery,
  buildAthenaDatePredicate,
} from "@internal/letter-sla-breaches-common";
import { addDays, startOfDay } from "date-fns";
import { TZDate } from "@date-fns/tz";

export default function buildAccessibleBreachesQuery(
  eventsTableName: string,
  letterVariantsTableName: string,
  now: Date,
  slaCalendarDays: number,
  daysToLookBack: number,
): AthenaQuery {
  const nowEuropeLondon = new TZDate(now, "Europe/London");
  const slaCutOff = startOfDay(
    addDays(startOfDay(nowEuropeLondon), -slaCalendarDays),
  );

  return {
    queryString: `WITH parameters AS (
    SELECT from_iso8601_timestamp(?) AS sla_cutoff
),
accessible_pack_specs AS (
    SELECT DISTINCT spec_id
    FROM ${letterVariantsTableName}
    CROSS JOIN UNNEST(CAST(packspecificationids AS ARRAY(VARCHAR))) AS t(spec_id)
    WHERE volumegroupid = 'accessible'
),
recent_letter_events AS (
    SELECT domainid, supplierid, specificationid, status, campaignid, clientid, from_iso8601_timestamp(time) AS event_time
    FROM ${eventsTableName}
    WHERE ${buildAthenaDatePredicate(now, daysToLookBack)}
),
allocated_letters AS (
    SELECT domainid, supplierid, specificationid, campaignid, clientid
    FROM recent_letter_events
    WHERE status = 'PENDING'
    AND specificationid IN (SELECT spec_id FROM accessible_pack_specs)
    GROUP BY domainid, supplierid, specificationid, campaignid, clientid
    HAVING min(event_time) < (SELECT sla_cutoff FROM parameters)
),
completed_letters AS (
    SELECT domainid
    FROM recent_letter_events
    WHERE status IN ('REJECTED', 'FAILED', 'CANCELLED', 'FORWARDED', 'DISPATCHED', 'RETURNED', 'DELIVERED')
    AND specificationid IN (SELECT spec_id FROM accessible_pack_specs)
    GROUP BY domainid
)
SELECT supplierid, campaignid, clientid, count(*) AS breach_count
FROM allocated_letters
WHERE domainid NOT IN (SELECT domainid FROM completed_letters)
GROUP BY supplierid, campaignid, clientid`,
    executionParameters: [slaCutOff.toISOString()],
  };
}
