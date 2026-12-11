"""E2E coverage for the 24-hour letter allocation grace period (CCM-25127)."""

import json
import os
import time
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from typing import Any

import boto3
import pytest
from botocore.exceptions import BotoCoreError, ClientError
from lib.constants import resolve_aws_account_id

pytestmark = pytest.mark.devtest

AWS_REGION = os.getenv("AWS_REGION", "eu-west-2")
AWS_ACCOUNT_ID = resolve_aws_account_id()
ENV = os.environ.get("TARGET_ENVIRONMENT") or os.environ.get("ENVIRONMENT") or "main"
BUCKET_PREFIX = f"nhs-{AWS_ACCOUNT_ID}-{AWS_REGION}-{ENV}-supapi"
SUB_BUCKET = f"{BUCKET_PREFIX}-eventsubeventcache"
PUB_BUCKET = f"{BUCKET_PREFIX}-eventcache"
REPORTING_BUCKET = f"{BUCKET_PREFIX}-supapi-reporting"
STATE_MACHINE_ARN = (
    f"arn:aws:states:{AWS_REGION}:{AWS_ACCOUNT_ID}:stateMachine:"
    f"nhs-{ENV}-supapi-letter-sla-breaches"
)
LAMBDA_NAME = f"nhs-{ENV}-supapi-populateunallocatedbreaches"
LOG_GROUPS = {
    name: f"/aws/lambda/nhs-{ENV}-supapi-populate{name}breaches"
    for name in ("unallocated", "sameday", "standard")
}
s3 = boto3.client("s3", region_name=AWS_REGION)
sfn = boto3.client("stepfunctions", region_name=AWS_REGION)
logs_client = boto3.client("logs", region_name=AWS_REGION)
cloudwatch = boto3.client("cloudwatch", region_name=AWS_REGION)
athena = boto3.client("athena", region_name=AWS_REGION)
glue = boto3.client("glue", region_name=AWS_REGION)
sts = boto3.client("sts", region_name=AWS_REGION)


def registered_cache_prefix(bucket: str) -> str:
    """Return the S3 prefix (YYYY/MM/DD/HH/) for the most recent Glue partition."""
    pages = glue.get_paginator("get_partitions").paginate(
        DatabaseName=f"nhs-{ENV}-supapi-supplier",
        TableName=bucket.replace("-", "_"),
    )
    partitions = [
        partition for page in pages for partition in page.get("Partitions", [])
    ]
    assert partitions, f"No registered Glue partitions for {bucket}"
    newest_partition = max(partitions, key=lambda item: item["Values"])
    values = newest_partition["Values"]
    assert len(values) == 4 and all(value.isdigit() for value in values), (
        f"Unexpected partition values for {bucket}: {values}"
    )
    date_prefix = "/".join(values) + "/"
    descriptor = newest_partition["StorageDescriptor"]
    assert descriptor["Location"] == f"s3://{bucket}/{date_prefix}", (
        f"Unexpected partition location: {descriptor['Location']}"
    )
    assert (
        descriptor["InputFormat"] == "org.apache.hadoop.mapred.TextInputFormat"
        and descriptor["SerdeInfo"]["SerializationLibrary"]
        == "org.openx.data.jsonserde.JsonSerDe"
    ), f"Unsupported cache partition format for {bucket}: {descriptor}"
    return date_prefix


def object_versions(bucket: str, key: str) -> list[dict[str, Any]]:
    pages = s3.get_paginator("list_object_versions").paginate(Bucket=bucket, Prefix=key)
    return [
        item
        for page in pages
        for field in ("Versions", "DeleteMarkers")
        for item in page.get(field, [])
        if item["Key"] == key
    ]


def delete_versions(bucket: str, key: str) -> None:
    for item in object_versions(bucket, key):
        s3.delete_object(Bucket=bucket, Key=key, VersionId=item["VersionId"])
    assert not object_versions(bucket, key), f"Object versions remain: {bucket}/{key}"


def query_logs(group: str, start_ms: int, end_ms: int) -> list[dict[str, Any]]:
    pages = logs_client.get_paginator("filter_log_events").paginate(
        logGroupName=group, startTime=start_ms, endTime=end_ms
    )
    messages = []
    for page in pages:
        for event in page["events"]:
            try:
                message = json.loads(event["message"])
            except json.JSONDecodeError:
                continue
            if isinstance(message, dict):
                messages.append(message)
    return messages


def query_rows(query_id: str) -> list[dict[str, str | None]]:
    pages = athena.get_paginator("get_query_results").paginate(
        QueryExecutionId=query_id
    )
    rows = [row["Data"] for page in pages for row in page["ResultSet"]["Rows"]]
    assert rows, f"Athena query {query_id} returned no header row"
    headers = [item["VarCharValue"] for item in rows[0]]
    return [
        dict(zip(headers, (item.get("VarCharValue") for item in row), strict=True))
        for row in rows[1:]
    ]


def wait_for_no_running_executions() -> None:
    deadline = time.monotonic() + 360
    while time.monotonic() < deadline:
        running = sfn.list_executions(
            stateMachineArn=STATE_MACHINE_ARN, statusFilter="RUNNING", maxResults=1
        )
        if not running["executions"]:
            return
        time.sleep(2)
    raise TimeoutError("Cannot clean up while an SLA execution is still running")


def run_sla_step_function(
    evaluation_date: str, query_ids: set[str]
) -> tuple[int, str, list[dict[str, Any]], list[dict[str, str | None]]]:
    running = sfn.list_executions(
        stateMachineArn=STATE_MACHINE_ARN, statusFilter="RUNNING", maxResults=1
    )
    assert not running["executions"], "Another SLA execution is already running"
    start_ms = int(time.time() * 1000)
    response = sfn.start_execution(
        stateMachineArn=STATE_MACHINE_ARN, input=json.dumps({"date": evaluation_date})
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
    end_ms = int(desc["stopDate"].timestamp() * 1000) + 1000

    queries: dict[str, str] = {}
    messages: list[dict[str, Any]] = []
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline and len(queries) < len(LOG_GROUPS):
        for branch, group in LOG_GROUPS.items():
            branch_messages = query_logs(group, start_ms, end_ms)
            if branch == "unallocated":
                messages = branch_messages
            ids = {
                message["queryExecutionId"]
                for message in branch_messages
                if message.get("description") == "Started Athena query"
                and "queryExecutionId" in message
            }
            assert len(ids) <= 1, (
                f"Cannot attribute {branch} Athena queries to {execution_arn}: {ids}"
            )
            if ids:
                query_ids.update(ids)
                queries[branch] = ids.pop()
        if len(queries) < len(LOG_GROUPS):
            time.sleep(2)
    assert len(queries) == len(LOG_GROUPS), (
        f"Missing Athena query IDs for {execution_arn}: {queries}"
    )
    assert desc["status"] == "SUCCEEDED", (
        f"Execution {execution_arn} ended with {desc['status']}"
    )
    output = json.loads(desc["output"])
    branch_output = output.get("populateUnallocatedBreaches")
    assert branch_output and branch_output["status"] == "SUCCESS", (
        f"Unallocated branch did not run: {output}"
    )
    query_id = queries["unallocated"]
    rows = query_rows(query_id)
    print(f"[E2E] query={query_id} count={branch_output['breachCount']}")
    return int(branch_output["breachCount"]), query_id, messages, rows


def remove_query_outputs(query_ids: set[str]) -> None:
    errors = []
    for query_id in query_ids:
        try:
            query = athena.get_query_execution(QueryExecutionId=query_id)[
                "QueryExecution"
            ]
            location = query["ResultConfiguration"]["OutputLocation"]
            expected = f"s3://{REPORTING_BUCKET}/athena-output/{query_id}.csv"
            assert location == expected, (
                f"Unexpected Athena output location: {location}"
            )
            for suffix in (".csv", ".csv.metadata"):
                delete_versions(REPORTING_BUCKET, f"athena-output/{query_id}{suffix}")
            print(f"[E2E] deleted and verified Athena output versions for {query_id}")
        except (AssertionError, BotoCoreError, ClientError, KeyError) as error:
            errors.append(f"{query_id}: {error}")
    assert not errors, f"Could not clean all Athena outputs: {errors}"


def event_envelope(
    scenario: str, run_id: str, client_id: str, timestamp: datetime, publication: bool
) -> dict[str, Any]:
    domain_id = f"qa-e2e-unallocated-{scenario}-{run_id}"
    event_time = timestamp.isoformat()
    data = {
        "domainId": domain_id,
        "status": "PENDING" if publication else "PREPARED",
    }
    if publication:
        data["supplierId"] = f"qa-e2e-unallocated-supplier-{run_id}"
    else:
        data.update(
            {
                "clientId": client_id,
                "campaignId": f"qa-e2e-unallocated-{scenario}-{run_id}",
                "letterVariantId": f"qa-e2e-unallocated-variant-{run_id}",
            }
        )
    message = {
        "specversion": "1.0",
        "id": str(uuid.uuid4()),
        "source": "qa-e2e-unallocated",
        "type": (
            "uk.nhs.notify.supplier-api.letter.PENDING.v1"
            if publication
            else "uk.nhs.notify.letter-rendering.letter-request.prepared.v1"
        ),
        "time": event_time,
        "subject": domain_id,
        "data": data,
    }
    topic = "eventpub" if publication else "eventsub"
    return {
        "Type": "Notification",
        "MessageId": str(uuid.uuid4()),
        "TopicArn": f"arn:aws:sns:{AWS_REGION}:{AWS_ACCOUNT_ID}:nhs-{ENV}-supapi-{topic}",
        "Message": json.dumps(message),
        "Timestamp": event_time,
        "UnsubscribeURL": "https://example.invalid/qa",
    }


def metric_points(
    client_id: str, campaign: str, start: datetime
) -> list[dict[str, Any]]:
    return cloudwatch.get_metric_statistics(
        Namespace=LAMBDA_NAME,
        MetricName="UnallocatedBreachCount",
        Dimensions=[
            {"Name": "SupplierId", "Value": "unknown"},
            {"Name": "ClientId", "Value": client_id},
            {"Name": "CampaignId", "Value": campaign},
        ],
        StartTime=start - timedelta(minutes=1),
        EndTime=datetime.now(UTC) + timedelta(minutes=1),
        Period=60,
        Statistics=["Sum", "SampleCount"],
    )["Datapoints"]

@pytest.fixture(scope="module")
def unallocated_test_batch() -> Iterator[dict[str, Any]]:
    actual_account = sts.get_caller_identity()["Account"]
    assert actual_account == AWS_ACCOUNT_ID, (
        f"Active AWS account {actual_account} does not match expected {AWS_ACCOUNT_ID}"
    )
    if os.getenv("ENVIRONMENT") and os.getenv("TARGET_ENVIRONMENT"):
        assert os.environ["ENVIRONMENT"] == os.environ["TARGET_ENVIRONMENT"]
    for bucket in (SUB_BUCKET, PUB_BUCKET, REPORTING_BUCKET):
        assert s3.get_bucket_versioning(Bucket=bucket).get("Status") == "Enabled", (
            f"Versioning must be enabled for {bucket}"
        )

    sub_date_prefix = registered_cache_prefix(SUB_BUCKET)
    pub_date_prefix = registered_cache_prefix(PUB_BUCKET)

    run_id = uuid.uuid4().hex
    client_id = f"qa-e2e-unallocated-{run_id}"
    evaluation = datetime.now(UTC)
    scenario_ages = {
        "2h": 2,
        "23h": 23,
        "25h": 25,
        "allocated": 25,
    }
    campaigns = {
        scenario: f"qa-e2e-unallocated-{scenario}-{run_id}"
        for scenario in scenario_ages
    }

    objects: list[tuple[str, str]] = []
    query_ids: set[str] = set()
    baseline: int | None = None
    seeded = False

    def seed_event(bucket: str, key: str, scenario: str, age_hours: int) -> None:
        nonlocal seeded
        assert not object_versions(bucket, key), (
            f"Test key already exists: {bucket}/{key}"
        )
        body = event_envelope(
            scenario,
            run_id,
            client_id,
            evaluation - timedelta(hours=age_hours),
            bucket == PUB_BUCKET,
        )
        response = s3.put_object(
            Bucket=bucket,
            Key=key,
            Body=(json.dumps(body) + "\n").encode(),
            ContentType="application/json",
        )
        seeded = True
        objects.append((bucket, key))
        assert response.get("VersionId"), (
            f"No version ID returned for {bucket}/{key}"
        )
        print(f"[E2E] seeded s3://{bucket}/{key}, version={response['VersionId']}")

    try:
        baseline, _, _, _ = run_sla_step_function(evaluation.isoformat(), query_ids)

        for scenario, age_hours in scenario_ages.items():
            sub_key = f"{sub_date_prefix}qa-e2e-unallocated-{scenario}-{run_id}.json"
            seed_event(SUB_BUCKET, sub_key, scenario, age_hours)

        pub_key = f"{pub_date_prefix}qa-e2e-unallocated-allocated-{run_id}.json"
        seed_event(PUB_BUCKET, pub_key, "allocated", scenario_ages["allocated"])

        total, query_id, _, rows = run_sla_step_function(
            evaluation.isoformat(), query_ids
        )
        assert total == baseline + 1, (
            f"Expected seeded total {baseline + 1}, got {total}"
        )
        matching = [row for row in rows if row.get("clientid") == client_id]
        assert matching == [
            {
                "supplierid": None,
                "clientid": client_id,
                "campaignid": campaigns["25h"],
                "breach_count": "1",
            }
        ], f"Unexpected test query rows: {matching}"
        deadline = time.monotonic() + 480
        points = []
        while time.monotonic() < deadline:
            points = metric_points(client_id, campaigns["25h"], evaluation)
            if points:
                break
            time.sleep(5)
        assert sum(point["Sum"] for point in points) == 1, (
            f"Expected one CloudWatch 25h breach metric: {points}"
        )
        messages = query_logs(
            LOG_GROUPS["unallocated"],
            int(evaluation.timestamp() * 1000),
            int(time.time() * 1000),
        )
        yield {
            "client_id": client_id,
            "campaigns": campaigns,
            "rows": matching,
            "messages": messages,
            "query_id": query_id,
            "evaluation": evaluation,
        }
    finally:
        errors = []
        if seeded:
            wait_for_no_running_executions()
            for bucket, key in objects:
                try:
                    delete_versions(bucket, key)
                except (AssertionError, BotoCoreError, ClientError, KeyError) as error:
                    errors.append(f"Input cleanup {bucket}/{key}: {error}")
            if not errors:
                try:
                    final, _, _, rows = run_sla_step_function(
                        evaluation.isoformat(), query_ids
                    )
                    assert final == baseline, (
                        f"Expected restored baseline {baseline}, got {final}"
                    )
                    assert not any(row.get("clientid") == client_id for row in rows), (
                        f"Test rows remain for {client_id}"
                    )
                except (
                    AssertionError,
                    BotoCoreError,
                    ClientError,
                    KeyError,
                    TimeoutError,
                    ValueError,
                ) as error:
                    errors.append(f"Baseline restoration: {error}")
        try:
            remove_query_outputs(query_ids)
        except (AssertionError, BotoCoreError, ClientError, KeyError) as error:
            errors.append(f"Athena cleanup: {error}")
        assert not errors, f"E2E cleanup or verification failed: {errors}"

@pytest.mark.parametrize(
    ("scenario", "expected_count"),
    [("2h", 0), ("23h", 0), ("25h", 1), ("allocated", 0)],
)
def test_unallocated_letter_grace_period(
    unallocated_test_batch: dict[str, Any], scenario: str, expected_count: int
) -> None:
    batch = unallocated_test_batch
    campaign = batch["campaigns"][scenario]
    rows = [row for row in batch["rows"] if row.get("campaignid") == campaign]
    assert sum(int(row["breach_count"]) for row in rows) == expected_count
    metrics = [
        message
        for message in batch["messages"]
        if message.get("ClientId") == batch["client_id"]
        and message.get("CampaignId") == campaign
        and "UnallocatedBreachCount" in message
    ]
    assert (
        sum(int(metric["UnallocatedBreachCount"]) for metric in metrics)
        == expected_count
    )
    if not expected_count:
        assert not metric_points(batch["client_id"], campaign, batch["evaluation"])
