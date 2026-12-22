#!/usr/bin/env python3

import csv
import sys
from datetime import datetime, timedelta, timezone

SAME_DAY_SUPPLIER = "synertec"


def count_value(value):
    """Return an integer count, or None if the value is blank or invalid."""
    try:
        return int(value.strip().replace(",", ""))
    except (AttributeError, ValueError):
        return None


def display_count(value):
    number = count_value(value)
    return f"{number:,}" if number is not None else (value or "unknown").strip()


def main():
    if len(sys.argv) != 2:
        print(f"Usage: {sys.argv[0]} path/to/file.csv")
        return 2

    csv_file = sys.argv[1]
    today = datetime.now(timezone.utc).date()
    one_day_ago = today - timedelta(days=1)
    three_days_ago = today - timedelta(days=3)
    four_days_ago = today - timedelta(days=4)

    today_rows = 0


    try:
        with open(csv_file, newline="", encoding="utf-8-sig") as file:
            rows = csv.DictReader(file)

            for row in rows:
                try:
                    allocated_day = datetime.strptime(
                        row["allocated_day"].strip(), "%Y-%m-%d"
                    ).date()
                except (KeyError, AttributeError, ValueError):
                    print(f"Skipping row with an invalid date: {row}")
                    continue

                supplier = (row.get("supplier_id") or "").strip()
                allocated = row.get("allocated_count", "")
                allocated_time = row.get("allocated_time", "")
                received = row.get("received_count", "")
                rejected = row.get("rejected_count", "")
                complete = row.get("complete_count", "")
                outstanding = row.get("outstanding_count", "")

                received_n = count_value(received)
                rejected_n = count_value(rejected)
                outstanding_n = count_value(outstanding)

                if allocated_day == today:
                    today_rows += 1
                    print(
                        f"Today, starting at {allocated_time} {supplier}: "
                        f"{display_count(allocated)} allocated, "
                        f"{display_count(received)} received, "
                        f"{display_count(rejected)} rejected, "
                        f"{display_count(complete)} complete, and "
                        f"{display_count(outstanding)} outstanding."
                    )
                    if received_n is not None and received_n > 0:
                        print("  Received count is positive.")
                    else:
                        print("  Received count is zero or unavailable.")

                if (
                    supplier == SAME_DAY_SUPPLIER
                    and allocated_day == one_day_ago
                ):
                    print(
                        f"Yesterday, starting at {allocated_time} {supplier} had "
                        f"{display_count(outstanding)} outstanding; expected 0."
                    )
                    if outstanding_n != 0:
                        print("  Alert: outstanding count should be 0.")

                if allocated_day == three_days_ago:
                    print(
                        f"{allocated_day.isoformat()}, starting at {allocated_time} {supplier}: "
                        f"{display_count(allocated)} allocated, "
                        f"{display_count(received)} received, "
                        f"{display_count(rejected)} rejected, "
                        f"{display_count(complete)} complete, and "
                        f"{display_count(outstanding)} outstanding."
                    )
                    if outstanding_n != 0:
                        print("  Alert: expected no outstanding letters.")

                if allocated_day == four_days_ago and outstanding_n not in (None, 0):
                    print(
                        f"For comparison, on {allocated_day.isoformat()}, starting at {allocated_time} "
                        f"{supplier} had {display_count(outstanding)} outstanding."
                    )

                # Today's counts are shown above, but aren't checked against thresholds.
                if allocated_day != today and not (
                    rejected_n is not None and 0 <= rejected_n <= 9
                ):
                    print(
                        f"Rejected-count alert: {supplier} had "
                        f"{display_count(rejected)} rejected on "
                        f"{allocated_day.isoformat()}; expected 0-9."
                    )

    except OSError as error:
        print(f"Could not read {csv_file}: {error}", file=sys.stderr)
        return 1

    if today_rows == 0:
        print(f"No rows for today ({today.isoformat()}) were found in the CSV.")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
