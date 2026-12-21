import io
import json
import os
import time
import uuid
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import boto3
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from lib.constants import resolve_aws_account_id
pytestmark = pytest.mark.devtest

AWS_REGION = os.getenv("AWS_REGION", "eu-west-2")
AWS_ACCOUNT_ID = resolve_aws_account_id()
ENV = os.environ["TARGET_ENVIRONMENT"]
REPORTING_BUCKET = f"nhs-{AWS_ACCOUNT_ID}-{AWS_REGION}-{ENV}-supapi-supapi-reporting"
STATE_MACHINE_ARN = (
    f"arn:aws:states:{AWS_REGION}:{AWS_ACCOUNT_ID}:stateMachine:"
    f"nhs-{ENV}-supapi-letter-sla-breaches"
)
LOG_GROUP_NAME = f"/aws/lambda/nhs-{ENV}-supapi-populatesamedaybreaches"
ALARM_NAME = f"nhs-{ENV}-supapi-sameday-breaches"
LONDON_TZ = ZoneInfo("Europe/London")
TERMINAL_STATUSES = (
    "DISPATCHED",
    "FAILED",
    "CANCELLED",
    "REJECTED",
    "FORWARDED",
    "RETURNED",
    "DELIVERED",
)

s3 = boto3.client("s3", region_name=AWS_REGION)
sfn = boto3.client("stepfunctions", region_name=AWS_REGION)
logs_client = boto3.client("logs", region_name=AWS_REGION)
cloudwatch = boto3.client("cloudwatch", region_name=AWS_REGION)
athena = boto3.client("athena", region_name=AWS_REGION)
sts = boto3.client("sts", region_name=AWS_REGION)


def execution_states(execution_arn):
    pages = sfn.get_paginator("get_execution_history").paginate(
        executionArn=execution_arn
    )
    return [
        event["stateEnteredEventDetails"]["name"]
        for page in pages
        for event in page["events"]
        if "stateEnteredEventDetails" in event
    ]


def wait_for_execution(execution_arn):
    deadline = time.monotonic() + 360
    while time.monotonic() < deadline:
        desc = sfn.describe_execution(executionArn=execution_arn)
        if desc["status"] != "RUNNING":
            assert desc["status"] == "SUCCEEDED", (
                f"Execution {execution_arn} ended with {desc['status']}"
            )
            return desc
        time.sleep(2)
    raise TimeoutError(f"Execution still running: {execution_arn}")


def assert_no_running_executions():
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        response = sfn.list_executions(
            stateMachineArn=STATE_MACHINE_ARN, statusFilter="RUNNING", maxResults=1
        )
        if not response["executions"]:
            return
        time.sleep(2)
    raise AssertionError("Another SLA execution is still listed as running")


def run_sla_step_function(
    evaluation_date, client_id, expect_test_breach, expected_campaigns=None
):
    assert_no_running_executions()
    response = sfn.start_execution(
        stateMachineArn=STATE_MACHINE_ARN,
        input=json.dumps({"date": evaluation_date}),
    )
    execution_arn = response["executionArn"]
    print(f"\n[E2E] execution={execution_arn} evaluation_date={evaluation_date}")
    desc = wait_for_execution(execution_arn)
    assert "PopulateSamedayBreaches" in execution_states(execution_arn), (
        f"Execution skipped Same Day calculation: {execution_arn}"
    )

    start_ms = int(desc["startDate"].timestamp() * 1000)
    end_ms = int(desc["stopDate"].timestamp() * 1000) + 1000
    deadline = time.monotonic() + 180
    metric_deadline = None
    while time.monotonic() < deadline:
        pages = logs_client.get_paginator("filter_log_events").paginate(
            logGroupName=LOG_GROUP_NAME, startTime=start_ms, endTime=end_ms
        )
        messages = []
        for page in pages:
            for entry in page["events"]:
                try:
                    message = json.loads(entry["message"])
                except json.JSONDecodeError:
                    continue
                if isinstance(message, dict):
                    messages.append(message)

        totals = [m for m in messages if "SamedayBreachTotal" in m]
        counts = [m for m in messages if "SamedayBreachCount" in m]
        queries = [
            m["queryExecutionId"]
            for m in messages
            if m.get("description") == "Started Athena query"
            and "queryExecutionId" in m
        ]
        matching = [m for m in counts if m.get("ClientId") == client_id]
        found_campaigns = {m.get("CampaignId") for m in matching}
        metrics_ready = (
            bool(matching)
            and (expected_campaigns is None or expected_campaigns <= found_campaigns)
        )
        if queries and metric_deadline is None:
            metric_deadline = time.monotonic() + 45
        if queries and (
            (totals and (not expect_test_breach or metrics_ready))
            or time.monotonic() >= metric_deadline
        ):
            result_pages = athena.get_paginator("get_query_results").paginate(
                QueryExecutionId=queries[-1]
            )
            raw_rows = [
                row["Data"]
                for page in result_pages
                for row in page["ResultSet"]["Rows"]
            ]
            headers = [item["VarCharValue"] for item in raw_rows[0]]
            rows = [
                dict(zip(headers, (item.get("VarCharValue") for item in row)))
                for row in raw_rows[1:]
            ]
            aggregate = totals[-1]["SamedayBreachTotal"] if totals else "not logged"
            print(
                f"[E2E] query={queries[-1]} aggregate_total={aggregate} "
                f"test_metrics={matching} "
                f"test_rows={[r for r in rows if r.get('clientid') == client_id]}"
            )
            return counts, rows
        time.sleep(2)
    raise AssertionError(
        f"Timed out waiting for Same Day query for {execution_arn}, "
        f"window {start_ms}-{end_ms}"
    )


def rows_for_test(rows, batch):
    return [row for row in rows if row.get("clientid") == batch["client_id"]]


def metrics_for_test(counts, batch):
    return [metric for metric in counts if metric.get("ClientId") == batch["client_id"]]


@pytest.fixture(scope="module")
def sameday_test_batch():
    actual_account = sts.get_caller_identity()["Account"]
    assert actual_account == AWS_ACCOUNT_ID, (
        f"Active AWS account {actual_account} does not match expected {AWS_ACCOUNT_ID}"
    )

    today_london = datetime.now(LONDON_TZ)
    # Last day of the previous month (e.g. 30 Nov) -> 00:00 on the 1st of the current month
    allocation_day = today_london.replace(day=1) - timedelta(days=1)
    allocation = allocation_day.replace(hour=10, minute=0, second=0, microsecond=0)
    after_cutoff = allocation.replace(hour=16, minute=30)
    boundary = (allocation + timedelta(days=1)).replace(hour=0)
    before_boundary = boundary - timedelta(minutes=1)
    # 07:00 on the 1st of the new month: crosses midnight from prior month, still before 08:00 SLA deadline
    cross_month = boundary.replace(hour=7)
    run_id = uuid.uuid4().hex
    client_id = f"qa-sameday-client-{run_id[:8]}"
    supplier_id = "supplier1"
    cases = ("breach", "aftercutoff", "standard", "braille", "audio", *TERMINAL_STATUSES)
    campaigns = {case: f"qa-sameday-{case.lower()}-{run_id}" for case in cases}

    def row(case, status, specification, event_time=allocation):
        # TODO: CCM-26434: Cover the groupId delimiter change in the event transformer.
        return {
            "domainid": f"qa-sameday-{case}-{run_id}",
            "supplierid": supplier_id,
            "clientid": client_id,
            "campaignid": campaigns[case],
            "specificationid": specification,
            "status": status,
            "time": event_time.astimezone(timezone.utc).isoformat(),
        }

    rows = [
        row("breach", "PENDING", "notify-sameday"),
        row("aftercutoff", "PENDING", "notify-sameday", after_cutoff),
        row("standard", "PENDING", "notify-c5"),
        row("braille", "PENDING", "notify-braille"),
        row("audio", "PENDING", "notify-audio"),
    ]
    for status in TERMINAL_STATUSES:
        rows.append(row(status, "PENDING", "notify-sameday"))
        rows.append(row(status, status, "notify-sameday"))

    data = io.BytesIO()
    pq.write_table(pa.Table.from_pylist(rows), data)
    key = (
        f"parquet/eventpub/__year={allocation.year:04d}/"
        f"__month={allocation.month:02d}/__day={allocation.day:02d}/"
        f"qa-sameday-{run_id}.parquet"
    )
    assert s3.get_bucket_versioning(Bucket=REPORTING_BUCKET).get("Status") == "Enabled"
    result = s3.put_object(Bucket=REPORTING_BUCKET, Key=key, Body=data.getvalue())
    version_id = result.get("VersionId")
    if not version_id:
        raise RuntimeError(f"S3 did not return a version ID for test object {key}")
    print(f"\n[E2E] seeded s3://{REPORTING_BUCKET}/{key}, version={version_id}")
    try:
        yield {
            "key": key,
            "client_id": client_id,
            "supplier_id": supplier_id,
            "campaigns": campaigns,
            "before": before_boundary.astimezone(timezone.utc).isoformat(),
            "breach": boundary.astimezone(timezone.utc).isoformat(),
            "after_cutoff_breach": (boundary + timedelta(days=1))
            .astimezone(timezone.utc)
            .isoformat(),
            "cross_month": cross_month.astimezone(timezone.utc).isoformat(),
        }
    finally:
        s3.delete_object(Bucket=REPORTING_BUCKET, Key=key, VersionId=version_id)
        print(f"\n[E2E] deleted test object version {version_id}: {key}")


@pytest.fixture(scope="module")
def sameday_breach_events(sameday_test_batch):
    return run_sla_step_function(
        sameday_test_batch["breach"], sameday_test_batch["client_id"], True
    )


def test_ac1_ac2_sameday_letter_does_not_breach_before_cutoff_boundary(
    sameday_test_batch,
):
    counts, rows = run_sla_step_function(
        sameday_test_batch["before"], sameday_test_batch["client_id"], False
    )
    assert not rows_for_test(rows, sameday_test_batch)
    assert not metrics_for_test(counts, sameday_test_batch)


# Run before the other positive cases, which can already put the shared alarm into ALARM.
def test_ac4_ac5_alarm_triggers_once_and_does_not_duplicate(sameday_test_batch):
    alarms = cloudwatch.describe_alarms(AlarmNames=[ALARM_NAME])["MetricAlarms"]
    assert len(alarms) == 1
    if alarms[0]["StateValue"] == "ALARM":
        pytest.skip(f"{ALARM_NAME} is already in ALARM; cannot attribute a new transition")

    start = datetime.now(timezone.utc)
    counts, rows = run_sla_step_function(
        sameday_test_batch["breach"], sameday_test_batch["client_id"], True
    )
    assert len(metrics_for_test(counts, sameday_test_batch)) == 1
    assert len(rows_for_test(rows, sameday_test_batch)) == 1

    deadline = time.monotonic() + 420
    while time.monotonic() < deadline:
        alarms = cloudwatch.describe_alarms(AlarmNames=[ALARM_NAME])["MetricAlarms"]
        assert len(alarms) == 1
        alarm = alarms[0]
        if (
            alarm["StateValue"] == "ALARM"
            and alarm["StateTransitionedTimestamp"] >= start
        ):
            break
        time.sleep(5)
    else:
        raise AssertionError(f"{ALARM_NAME} did not transition to ALARM after {start}")
    first_transition_time = alarm["StateTransitionedTimestamp"]
    counts, rows = run_sla_step_function(
        sameday_test_batch["breach"], sameday_test_batch["client_id"], True
    )
    assert len(metrics_for_test(counts, sameday_test_batch)) == 1
    assert len(rows_for_test(rows, sameday_test_batch)) == 1
    time.sleep(15)
    alarm = cloudwatch.describe_alarms(AlarmNames=[ALARM_NAME])["MetricAlarms"][0]
    assert alarm["StateValue"] == "ALARM"
    assert alarm["StateTransitionedTimestamp"] == first_transition_time


def test_ac1_ac2_sameday_breach_detected_with_dimensions_at_cutoff(
    sameday_test_batch, sameday_breach_events
):
    counts, rows = sameday_breach_events
    matching = metrics_for_test(counts, sameday_test_batch)
    assert len(matching) == 1, f"Expected one test breach metric, got {matching}"
    assert matching[0]["SupplierId"] == sameday_test_batch["supplier_id"]
    assert matching[0]["ClientId"] == sameday_test_batch["client_id"]
    assert matching[0]["CampaignId"] == sameday_test_batch["campaigns"]["breach"]
    assert int(matching[0]["SamedayBreachCount"]) == 1
    matching_rows = rows_for_test(rows, sameday_test_batch)
    assert len(matching_rows) == 1
    assert matching_rows[0]["campaignid"] == sameday_test_batch["campaigns"]["breach"]
    assert int(matching_rows[0]["breach_count"]) == 1


def test_after_cutoff_sameday_breaches_at_end_of_following_day(sameday_test_batch):
    campaigns = sameday_test_batch["campaigns"]
    expected_campaigns = {campaigns["breach"], campaigns["aftercutoff"]}
    counts, rows = run_sla_step_function(
        sameday_test_batch["after_cutoff_breach"],
        sameday_test_batch["client_id"],
        True,
        expected_campaigns,
    )
    matching = metrics_for_test(counts, sameday_test_batch)
    after_cutoff = [
        metric for metric in matching if metric["CampaignId"] == campaigns["aftercutoff"]
    ]
    assert len(after_cutoff) == 1, f"Expected after-cutoff metric: {matching}"
    assert after_cutoff[0]["SupplierId"] == sameday_test_batch["supplier_id"]
    assert after_cutoff[0]["ClientId"] == sameday_test_batch["client_id"]
    assert int(after_cutoff[0]["SamedayBreachCount"]) == 1
    matching_rows = rows_for_test(rows, sameday_test_batch)
    assert {row["campaignid"] for row in matching_rows} == expected_campaigns
    assert all(int(row["breach_count"]) == 1 for row in matching_rows)


def test_ac3_terminal_and_non_sameday_letters_excluded_from_sameday_metrics(
    sameday_test_batch, sameday_breach_events
):
    counts, rows = sameday_breach_events
    matching = metrics_for_test(counts, sameday_test_batch)
    assert any(
        metric["CampaignId"] == sameday_test_batch["campaigns"]["breach"]
        for metric in matching
    ), "Positive-control breach metric missing"
    excluded = set(sameday_test_batch["campaigns"].values()) - {
        sameday_test_batch["campaigns"]["breach"]
    }
    assert not any(metric["CampaignId"] in excluded for metric in matching)
    assert not any(row["campaignid"] in excluded for row in rows_for_test(rows, sameday_test_batch))


def test_step_function_already_running_concurrency_guard(sameday_test_batch):
    assert_no_running_executions()
    payload = json.dumps({"date": sameday_test_batch["breach"]})
    exec_1 = sfn.start_execution(stateMachineArn=STATE_MACHINE_ARN, input=payload)
    time.sleep(0.5)
    exec_2 = sfn.start_execution(stateMachineArn=STATE_MACHINE_ARN, input=payload)
    arns = [exec_1["executionArn"], exec_2["executionArn"]]
    print(f"\n[E2E] concurrent executions={arns}")
    for arn in arns:
        wait_for_execution(arn)
    entered_by_exec = [execution_states(arn) for arn in arns]
    exited_early = [states for states in entered_by_exec if "ExitAlreadyRunning" in states]
    ran_full = [states for states in entered_by_exec if "PopulateSupplierConfigCache" in states]
    assert len(exited_early) == 1, f"Expected one early exit: {entered_by_exec}"
    assert "PopulateSupplierConfigCache" not in exited_early[0]
    assert len(ran_full) == 1, f"Expected one full execution: {entered_by_exec}"


def test_cross_month_lookback_window_excludes_non_sameday_letters(sameday_test_batch):
    counts, rows = run_sla_step_function(
        sameday_test_batch["cross_month"], sameday_test_batch["client_id"], True
    )
    matching = metrics_for_test(counts, sameday_test_batch)
    assert len(matching) == 1
    assert matching[0]["CampaignId"] == sameday_test_batch["campaigns"]["breach"]
    matching_rows = rows_for_test(rows, sameday_test_batch)
    assert len(matching_rows) == 1
    assert matching_rows[0]["campaignid"] == sameday_test_batch["campaigns"]["breach"]
