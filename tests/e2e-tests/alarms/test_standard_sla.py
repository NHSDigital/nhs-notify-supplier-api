"""E2E coverage for Standard Letter SLA monitoring and bank-holiday rules.

CCM-24041 covers weekday and weekend deadlines, exclusions and alert metrics.
CCM-24330 covers England and Wales bank holidays from the GOV.UK calendar.
"""

import io
import json
import os
import time
import uuid
from datetime import datetime, timezone
from urllib.request import urlopen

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
LOG_GROUP_NAME = f"/aws/lambda/nhs-{ENV}-supapi-populatestandardbreaches"
HOLIDAY_URL = "https://www.gov.uk/bank-holidays.json"
ALLOCATION_TIME = "2026-12-24T10:00:00Z"
BEFORE_BREACH = "2026-12-30T07:00:00Z"
AFTER_BREACH = "2026-12-31T07:00:00Z"
HOLIDAYS = {"2026-12-25", "2026-12-28"}

s3 = boto3.client("s3", region_name=AWS_REGION)
sfn = boto3.client("stepfunctions", region_name=AWS_REGION)
logs_client = boto3.client("logs", region_name=AWS_REGION)
sts = boto3.client("sts", region_name=AWS_REGION)
athena = boto3.client("athena", region_name=AWS_REGION)


def event(
    domain_id, supplier_id, client_id, campaign_id, specification_id, status,
    allocation_time=ALLOCATION_TIME,
):
    return {
        "domainid": domain_id,
        "supplierid": supplier_id,
        "clientid": client_id,
        "campaignid": campaign_id,
        "specificationid": specification_id,
        "status": status,
        "time": allocation_time,
    }


def run_sla_step_function(evaluation_date, expected_client_id=None):
    running = sfn.list_executions(
        stateMachineArn=STATE_MACHINE_ARN, statusFilter="RUNNING", maxResults=1
    )
    assert not running["executions"], "Another SLA execution is already running"
    response = sfn.start_execution(
        stateMachineArn=STATE_MACHINE_ARN,
        input=json.dumps({"date": evaluation_date}),
    )
    execution_arn = response["executionArn"]
    print(f"\n[E2E] execution={execution_arn} evaluation_date={evaluation_date}")

    deadline = time.monotonic() + 360
    while True:
        desc = sfn.describe_execution(executionArn=execution_arn)
        if desc["status"] != "RUNNING":
            break
        if time.monotonic() >= deadline:
            raise TimeoutError(f"Execution still running: {execution_arn}")
        time.sleep(2)
    assert desc["status"] == "SUCCEEDED", (
        f"Execution {execution_arn} ended with {desc['status']}"
    )

    history = sfn.get_paginator("get_execution_history").paginate(
        executionArn=execution_arn
    )
    states = {
        entry["stateEnteredEventDetails"]["name"]
        for page in history
        for entry in page["events"]
        if "stateEnteredEventDetails" in entry
    }
    assert "PopulateStandardBreaches" in states, (
        f"Execution did not invoke the standard Lambda: {execution_arn}"
    )

    start_ms = int(desc["startDate"].timestamp() * 1000)
    end_ms = int(desc["stopDate"].timestamp() * 1000) + 1000
    deadline = time.monotonic() + 180
    metric_deadline = None
    while time.monotonic() < deadline:
        pages = logs_client.get_paginator("filter_log_events").paginate(
            logGroupName=LOG_GROUP_NAME,
            startTime=start_ms,
            endTime=end_ms,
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

        assert not any(
            "Failed to fetch JSON" in str(message.get("description", ""))
            or "falling back to weekends only" in str(message.get("description", ""))
            for message in messages
        ), "Standard Lambda could not fetch the GOV.UK holiday calendar"
        totals = [m for m in messages if "StandardBreachTotal" in m]
        counts = [m for m in messages if "StandardBreachCount" in m]
        matching_counts = [
            m for m in counts
            if expected_client_id is None or m.get("ClientId") == expected_client_id
        ]
        queries = [
            m["queryExecutionId"]
            for m in messages
            if m.get("description") == "Started Athena query"
            and "queryExecutionId" in m
        ]
        if totals and metric_deadline is None:
            metric_deadline = time.monotonic() + 120
        if (
            totals
            and queries
            and (
                int(totals[-1]["StandardBreachTotal"]) == 0
                or matching_counts
                or time.monotonic() >= metric_deadline
            )
        ):
            cache = json.loads(
                s3.get_object(Bucket=REPORTING_BUCKET, Key="bank_holiday_cache/cache")[
                    "Body"
                ].read()
            )
            cached_dates = {
                item["date"] for item in cache["england-and-wales"]["events"]
            }
            assert HOLIDAYS <= cached_dates, (
                f"Expected holidays missing from deployed cache: {HOLIDAYS - cached_dates}"
            )
            result_pages = athena.get_paginator("get_query_results").paginate(
                QueryExecutionId=queries[-1]
            )
            result_rows = [
                row["Data"]
                for page in result_pages
                for row in page["ResultSet"]["Rows"]
            ]
            headers = [item["VarCharValue"] for item in result_rows[0]]
            rows = [
                dict(zip(headers, (item.get("VarCharValue") for item in row)))
                for row in result_rows[1:]
            ]
            print(
                f"[E2E] query={queries[-1]} total={totals[-1]['StandardBreachTotal']} "
                f"count_metrics={counts} rows={rows}"
            )
            return totals[-1], counts, rows
        time.sleep(2)
    raise AssertionError(
        f"Timed out waiting for standard metrics for {execution_arn} "
        f"between {start_ms} and {end_ms}"
    )

@pytest.fixture(scope="module")
def sla_test_batch():
    actual_account = sts.get_caller_identity()["Account"]
    assert actual_account == AWS_ACCOUNT_ID, (
        f"Active AWS account {actual_account} does not match expected {AWS_ACCOUNT_ID}"
    )


    with urlopen(HOLIDAY_URL, timeout=15) as response:
        calendar = json.load(response)
    dates = {item["date"] for item in calendar["england-and-wales"]["events"]}
    assert HOLIDAYS <= dates, f"GOV.UK calendar is missing {HOLIDAYS - dates}"

    run_id = uuid.uuid4().hex
    client_id = f"qa-bh-client-{run_id}"
    supplier_id = "supplier1"
    campaigns = {
        name: f"qa-bh-{name}-{run_id}"
        for name in ("breach", "dispatched", "braille", "audio", "sameday")
    }
    rows = []
    for name, specification in (
        ("breach", "notify-c5"),
        ("dispatched", "notify-c5"),
        ("braille", "notify-braille"),
        ("audio", "notify-audio"),
        ("sameday", "notify-sameday"),
    ):
        domain_id = f"qa-bh-{name}-{run_id}"
        rows.append(
            event(domain_id, supplier_id, client_id, campaigns[name], specification, "PENDING")
        )
        if name == "dispatched":
            rows.append(
                event(domain_id, supplier_id, client_id, campaigns[name], specification, "DISPATCHED")
            )

    data = io.BytesIO()
    pq.write_table(pa.Table.from_pylist(rows), data)
    key = f"parquet/eventpub/__year=2026/__month=12/__day=24/qa-bank-holiday-{run_id}.parquet"
    versioning = s3.get_bucket_versioning(Bucket=REPORTING_BUCKET)
    assert versioning.get("Status") == "Enabled", "Bucket versioning must be enabled"
    result = s3.put_object(Bucket=REPORTING_BUCKET, Key=key, Body=data.getvalue())
    version_id = result.get("VersionId")
    if not version_id:
        raise RuntimeError(f"S3 did not return a version ID for test object {key}")
    print(f"\n[E2E] seeded s3://{REPORTING_BUCKET}/{key}, version={version_id}")
    try:
        yield {
            "key": key,
            "supplier_id": supplier_id,
            "client_id": client_id,
            "campaigns": campaigns,
        }
    finally:
        s3.delete_object(Bucket=REPORTING_BUCKET, Key=key, VersionId=version_id)
        print(f"\n[E2E] deleted test object version {version_id}: {key}")


@pytest.fixture(scope="module")
def breach_day_events(sla_test_batch):
    return run_sla_step_function(AFTER_BREACH, sla_test_batch["client_id"])


def test_ac1_ac2_bank_holidays_delay_standard_letter_sla_breach(sla_test_batch):
    _, counts, rows = run_sla_step_function(BEFORE_BREACH)
    assert not any(m.get("ClientId") == sla_test_batch["client_id"] for m in counts)
    assert not any(row["clientid"] == sla_test_batch["client_id"] for row in rows)


def test_ac1_ac3_ac4_standard_breach_detected_with_dimensions(
    sla_test_batch, breach_day_events
):
    _, counts, _ = breach_day_events
    matching = [
        m
        for m in counts
        if m.get("ClientId") == sla_test_batch["client_id"]
        and m.get("CampaignId") == sla_test_batch["campaigns"]["breach"]
    ]
    assert len(matching) == 1, (
        f"Expected one StandardBreachCount metric for the test group; observed: {counts}"
    )
    assert matching[0]["SupplierId"] == sla_test_batch["supplier_id"]
    assert int(matching[0]["StandardBreachCount"]) == 1


def test_non_standard_and_dispatched_letters_excluded_from_breach_metrics(
    sla_test_batch, breach_day_events
):
    _, _, rows = breach_day_events
    matching = [r for r in rows if r["clientid"] == sla_test_batch["client_id"]]
    assert len(matching) == 1
    assert matching[0]["campaignid"] == sla_test_batch["campaigns"]["breach"]
    assert matching[0]["supplierid"] == sla_test_batch["supplier_id"]
    assert int(matching[0]["breach_count"]) == 1
    excluded = set(sla_test_batch["campaigns"].values()) - {
        sla_test_batch["campaigns"]["breach"]
    }
    assert not any(row["campaignid"] in excluded for row in matching)


@pytest.mark.skipif(
    (AWS_ACCOUNT_ID, ENV, AWS_REGION) != ("820178564574", "main", "eu-west-2"),
    reason="Weekday and weekend scenarios are approved only for supplier-dev main in eu-west-2",
)
@pytest.mark.parametrize(
    ("scenario", "allocation", "before", "after"),
    [
        (
            "weekday",
            "2026-12-07T10:00:00Z",
            "2026-12-09T07:00:00Z",
            "2026-12-10T07:00:00Z",
        ),
        (
            "weekend",
            "2026-12-05T10:00:00Z",
            "2026-12-08T07:00:00Z",
            "2026-12-09T07:00:00Z",
        ),
    ],
)
def test_standard_weekday_and_weekend_deadlines(
    scenario, allocation, before, after
):
    actual_account = sts.get_caller_identity()["Account"]
    assert (actual_account, AWS_ACCOUNT_ID, ENV, AWS_REGION) == (
        "820178564574",
        "820178564574",
        "main",
        "eu-west-2",
    ), "This test is approved only for supplier-dev main in eu-west-2"

    with urlopen(HOLIDAY_URL, timeout=15) as response:
        calendar = json.load(response)
    holidays = {item["date"] for item in calendar["england-and-wales"]["events"]}
    assert not holidays.intersection({"2026-12-07", "2026-12-08", "2026-12-09"})

    run_id = uuid.uuid4().hex
    client_id = f"qa-standard-{scenario}-client-{run_id}"
    campaign_id = f"qa-standard-{scenario}-campaign-{run_id}"
    supplier_id = "supplier1"
    allocation_date = datetime.fromisoformat(allocation.replace("Z", "+00:00"))
    key = (
        f"parquet/eventpub/__year={allocation_date:%Y}/__month={allocation_date:%m}/"
        f"__day={allocation_date:%d}/qa-standard-{scenario}-{run_id}.parquet"
    )
    rows = [
        event(
            f"qa-standard-{scenario}-{run_id}", supplier_id, client_id,
            campaign_id, "notify-c5", "PENDING", allocation,
        )
    ]
    data = io.BytesIO()
    pq.write_table(pa.Table.from_pylist(rows), data)
    assert s3.get_bucket_versioning(Bucket=REPORTING_BUCKET).get("Status") == "Enabled"
    result = s3.put_object(Bucket=REPORTING_BUCKET, Key=key, Body=data.getvalue())
    version_id = result.get("VersionId")
    if not version_id:
        raise RuntimeError(f"S3 did not return a version ID for test object {key}")
    print(f"\n[E2E] seeded s3://{REPORTING_BUCKET}/{key}, version={version_id}")
    try:
        _, before_counts, before_rows = run_sla_step_function(before)
        assert not any(row.get("clientid") == client_id for row in before_rows)
        assert not any(metric.get("ClientId") == client_id for metric in before_counts)

        _, after_counts, after_rows = run_sla_step_function(after, client_id)
        matching_rows = [row for row in after_rows if row.get("clientid") == client_id]
        assert len(matching_rows) == 1
        assert matching_rows[0]["supplierid"] == supplier_id
        assert matching_rows[0]["campaignid"] == campaign_id
        assert int(matching_rows[0]["breach_count"]) == 1
        matching_metrics = [
            metric for metric in after_counts
            if metric.get("ClientId") == client_id
            and metric.get("CampaignId") == campaign_id
        ]
        assert len(matching_metrics) == 1, (
            f"Expected one test-specific StandardBreachCount metric: {after_counts}"
        )
        assert matching_metrics[0]["SupplierId"] == supplier_id
        assert int(matching_metrics[0]["StandardBreachCount"]) == 1
    finally:
        s3.delete_object(Bucket=REPORTING_BUCKET, Key=key, VersionId=version_id)
        print(f"\n[E2E] deleted test object version {version_id}: {key}")
