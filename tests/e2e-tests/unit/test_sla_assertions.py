from datetime import datetime, timedelta, timezone
from importlib import import_module
from unittest.mock import Mock, call

import pytest


@pytest.fixture
def sameday(monkeypatch):
    monkeypatch.setenv("TARGET_ENVIRONMENT", "pr-unit")
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "unit-test")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "unit-test")
    monkeypatch.setenv("AWS_EC2_METADATA_DISABLED", "true")
    return import_module("alarms.test_sameday_sla")


def test_alarm_transition_skips_when_already_active(sameday, monkeypatch):
    describe = Mock(return_value={"MetricAlarms": [{"StateValue": "ALARM"}]})
    run = Mock()
    monkeypatch.setattr(sameday.cloudwatch, "describe_alarms", describe)
    monkeypatch.setattr(sameday, "run_sla_step_function", run)

    with pytest.raises(pytest.skip.Exception):
        sameday.test_ac4_ac5_alarm_triggers_once_and_does_not_duplicate({})
    run.assert_not_called()


def test_alarm_transition_must_follow_test_execution(sameday, monkeypatch):
    start = datetime(2026, 12, 10, tzinfo=timezone.utc)
    transition = start + timedelta(seconds=5)
    alarm = {
        "StateValue": "ALARM",
        "StateTransitionedTimestamp": transition,
        "StateUpdatedTimestamp": transition,
    }
    describe = Mock(side_effect=[
        {"MetricAlarms": [{"StateValue": "OK"}]},
        {"MetricAlarms": [{
            **alarm,
            "StateTransitionedTimestamp": start - timedelta(seconds=5),
        }]},
        {"MetricAlarms": [alarm]},
        {"MetricAlarms": [{
            **alarm,
            "StateUpdatedTimestamp": transition + timedelta(seconds=15),
        }]},
    ])
    batch = {"client_id": "test-client", "breach": "test-date"}
    run = Mock(return_value=(
        [{"ClientId": "test-client"}],
        [{"clientid": "test-client"}],
    ))
    monkeypatch.setattr(sameday.cloudwatch, "describe_alarms", describe)
    monkeypatch.setattr(sameday, "run_sla_step_function", run)
    monkeypatch.setattr(sameday, "datetime", Mock(now=Mock(return_value=start)))
    sleep = Mock()
    monkeypatch.setattr(sameday.time, "sleep", sleep)

    sameday.test_ac4_ac5_alarm_triggers_once_and_does_not_duplicate(batch)

    assert run.call_count == 2
    assert describe.call_count == 4
    assert sleep.call_args_list == [call(5), call(15)]
