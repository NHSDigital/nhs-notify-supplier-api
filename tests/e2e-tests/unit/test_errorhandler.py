from datetime import timedelta

import pytest
import requests
from lib.errorhandler import ErrorHandler


@pytest.mark.parametrize("status", [500, 502, 504])
def test_server_error_includes_safe_trace_details(status):
    response = requests.Response()
    response.status_code = status
    response.request = requests.Request(
        "GET",
        "https://example.test/letters?token=secret-query",
        headers={"X-Request-ID": "request-id", "Authorization": "secret-auth"},
    ).prepare()
    response.headers = requests.structures.CaseInsensitiveDict(
        {"X-Correlation-ID": "correlation-id", "Set-Cookie": "secret-cookie"}
    )
    response._content = b"secret-body"
    response.elapsed = timedelta(seconds=1)

    with pytest.raises(AssertionError) as error:
        ErrorHandler.handle_retry(response)

    message = str(error.value)
    assert f"Unexpected {status}" in message
    assert "request-id" in message
    assert "correlation-id" in message
    assert all(secret not in message for secret in (
        "secret-query", "secret-auth", "secret-cookie", "secret-body"
    ))


def test_rate_limit_retains_retry_message():
    response = requests.Response()
    response.status_code = 429
    with pytest.raises(AssertionError, match="Unexpected 429"):
        ErrorHandler.handle_retry(response)
