import re
from unittest.mock import Mock

import pytest
from botocore.exceptions import ClientError
from lib import letters


def test_fixture_releases_seeded_ids_even_when_readiness_fails(monkeypatch):
    monkeypatch.setattr(letters, "create_test_data", lambda count: ["letter-1"])
    released = Mock()
    monkeypatch.setattr(letters, "release_test_letters", released)
    fixture = letters.pending_letter_ids.__wrapped__()
    seed = next(fixture)

    with pytest.raises(TimeoutError):
        seed("https://example.test", {}, "/letters", timeout_s=0)

    with pytest.raises(StopIteration):
        next(fixture)
    released.assert_called_once_with(["letter-1"])


def test_cleanup_conditional_update_continues_after_errors(monkeypatch, caplog):
    def error(code):
        return ClientError({"Error": {"Code": code, "Message": "failure"}}, "UpdateItem")

    table = Mock()
    table.update_item.side_effect = [
        error("ConditionalCheckFailedException"),
        error("AccessDeniedException"),
        {},
    ]
    resource = Mock()
    resource.Table.return_value = table
    monkeypatch.setattr(letters.boto3, "resource", Mock(return_value=resource))
    monkeypatch.setenv("TARGET_ENVIRONMENT", "pr123")
    monkeypatch.setenv("TARGET_ACCOUNT_GROUP", "nhs-notify-supplier-api-dev")

    letters.release_test_letters(["changed", "failed", "pending"])

    resource.Table.assert_called_once_with("nhs-pr123-supapi-letters")
    update = table.update_item.call_args_list[2].kwargs
    assert update["Key"] == {"id": "pending", "supplierId": "supplier1"}
    assert update["ConditionExpression"] == "#status = :pending"
    assert update["ExpressionAttributeValues"][":supplier_status"] == "supplier1#ACCEPTED"
    assert re.fullmatch(
        r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z",
        update["ExpressionAttributeValues"][":updated_at"],
    )
    assert "could not release letter failed" in caplog.text
    assert "could not release letter changed" not in caplog.text
