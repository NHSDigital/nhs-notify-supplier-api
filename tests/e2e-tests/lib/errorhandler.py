from urllib.parse import urlsplit


codes_to_retry = [429, 504, 502]

# Request headers that are safe to log and help trace a request through Apigee and the backend
_TRACE_REQUEST_HEADERS = ["X-Request-ID", "X-Correlation-ID"]
_TRACE_RESPONSE_HEADERS = ["X-Request-ID", "X-Correlation-ID", "X-Apigee-fault-code"]


def describe_response(resp) -> str:
    """Summarise a response for diagnosing failures, without leaking auth headers."""
    request = resp.request
    request_trace_headers = {
        name: request.headers.get(name)
        for name in _TRACE_REQUEST_HEADERS
        if request.headers.get(name)
    }
    response_trace_headers = {
        name: resp.headers.get(name)
        for name in _TRACE_RESPONSE_HEADERS
        if resp.headers.get(name)
    }
    return (
        f"{request.method} {urlsplit(request.url).path} -> {resp.status_code} "
        f"(elapsed {resp.elapsed.total_seconds():.2f}s)\n"
        f"request trace headers: {request_trace_headers}\n"
        f"response trace headers: {response_trace_headers}"
    )


class ErrorHandler:
    @staticmethod
    def handle_retry(resp):
        if resp.status_code in codes_to_retry:
            detail = f"\n{describe_response(resp)}" if resp.status_code >= 500 else ""
            raise AssertionError(f"Unexpected {resp.status_code}{detail}")
        if resp.status_code >= 500:
            raise AssertionError(f"Unexpected {resp.status_code}\n{describe_response(resp)}")
