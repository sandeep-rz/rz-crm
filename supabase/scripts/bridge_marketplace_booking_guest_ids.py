#!/usr/bin/env python3
"""One-time CRM bridge: marketplace booking guest ids -> PMS guest ids.

Reads CRM via SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY and booking pairs from
a JSON file produced from PMS. Does not print secrets.
"""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from collections import defaultdict
from pathlib import Path

ACCOUNT_ID = "4126c1a2-86ef-45c5-a3f4-4322635e5a46"
INTEGRATION_ID = "b21c4085-f5d4-4031-9cbe-b105af5fb895"


def load_env(path: Path) -> dict[str, str]:
    env: dict[str, str] = {}
    for line in path.read_text().splitlines():
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        env[key.strip()] = value.strip().strip('"').strip("'")
    return env


class Crm:
    def __init__(self, base: str, key: str) -> None:
        self.base = base.rstrip("/")
        self.key = key

    def request(self, method: str, path: str, params: dict | None = None, body=None, prefer: str | None = None):
        url = self.base + path
        if params:
            url += "?" + urllib.parse.urlencode(params, doseq=True)
        headers = {
            "apikey": self.key,
            "Authorization": f"Bearer {self.key}",
            "Accept": "application/json",
        }
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        if prefer:
            headers["Prefer"] = prefer
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req) as resp:
                raw = resp.read()
                payload = json.loads(raw) if raw else None
                return payload, resp.headers.get("content-range")
        except urllib.error.HTTPError as err:
            detail = err.read().decode()
            raise RuntimeError(f"{method} {path} failed: {err.code} {detail}") from err

    def get_all(self, path: str, params: dict, page: int = 1000):
        rows = []
        start = 0
        while True:
            query = dict(params)
            query["limit"] = str(page)
            query["offset"] = str(start)
            batch, _ = self.request("GET", path, query)
            rows.extend(batch or [])
            if not batch or len(batch) < page:
                return rows
            start += page


def main() -> int:
    apply = "--apply" in sys.argv
    pairs_path = Path(sys.argv[1])
    env = load_env(Path("/Users/mac/Downloads/rz-crm/.env.local"))
    crm = Crm(env["NEXT_PUBLIC_SUPABASE_URL"], env["SUPABASE_SERVICE_ROLE_KEY"])
    pairs = json.loads(pairs_path.read_text())
    by_booking = {row["booking_id"]: row for row in pairs}

    reservations = crm.get_all(
        "/rest/v1/pms_reservations",
        {
            "account_id": f"eq.{ACCOUNT_ID}",
            "pms_integration_id": f"eq.{INTEGRATION_ID}",
            "canonical_reservation_id": "is.null",
            "metadata->>source_type": "eq.bookings",
            "select": "id,external_reservation_id,external_guest_id,contact_id",
        },
    )
    maps = crm.get_all(
        "/rest/v1/pms_contact_external_identities",
        {
            "account_id": f"eq.{ACCOUNT_ID}",
            "pms_integration_id": f"eq.{INTEGRATION_ID}",
            "select": "id,external_guest_id,contact_id,canonical_external_guest_id",
        },
    )
    map_by_guest = {row["external_guest_id"]: row for row in maps}
    contacts_before, contact_range = crm.request(
        "GET",
        "/rest/v1/contacts",
        {"account_id": f"eq.{ACCOUNT_ID}", "select": "id", "limit": "1"},
        prefer="count=exact",
    )
    del contacts_before

    rewrites = []
    maps_to_create = {}
    retire = {}
    problems = []
    for reservation in reservations:
        pair = by_booking.get(reservation["external_reservation_id"])
        if not pair:
            problems.append(f"missing PMS booking {reservation['external_reservation_id']}")
            continue
        marketplace = pair["marketplace_user_id"]
        pms_guest = pair["pms_guest_id"]
        current = reservation["external_guest_id"]
        if current == pms_guest:
            continue
        if current != marketplace:
            problems.append(
                f"reservation {reservation['id']} guest {current} is neither marketplace nor PMS id"
            )
            continue
        marketplace_map = map_by_guest.get(marketplace)
        if not marketplace_map or marketplace_map.get("canonical_external_guest_id"):
            problems.append(f"marketplace guest {marketplace} is unmapped or already retired")
            continue
        if reservation["contact_id"] != marketplace_map["contact_id"]:
            problems.append(f"reservation {reservation['id']} contact does not match marketplace map")
            continue
        pms_map = map_by_guest.get(pms_guest)
        if pms_map and pms_map["contact_id"] != marketplace_map["contact_id"]:
            problems.append(f"PMS guest {pms_guest} maps to a different contact")
            continue
        if pms_map and pms_map.get("canonical_external_guest_id"):
            problems.append(f"PMS guest {pms_guest} is already retired")
            continue
        if not pms_map:
            maps_to_create[pms_guest] = marketplace_map["contact_id"]
        retire[marketplace] = pms_guest
        rewrites.append(reservation["id"])

    summary = {
        "booking_reservations": len(reservations),
        "rewrites": len(rewrites),
        "maps_to_create": len(maps_to_create),
        "marketplace_aliases_to_retire": len(retire),
        "problems": problems,
        "contacts_before": contact_range,
        "apply": apply,
    }
    print(json.dumps(summary, indent=2))
    if problems:
        return 1
    if not apply:
        return 0

    if maps_to_create:
        payload = [
            {
                "account_id": ACCOUNT_ID,
                "pms_integration_id": INTEGRATION_ID,
                "external_guest_id": guest_id,
                "contact_id": contact_id,
            }
            for guest_id, contact_id in maps_to_create.items()
        ]
        crm.request(
            "POST",
            "/rest/v1/pms_contact_external_identities",
            body=payload,
            prefer="return=minimal",
        )

    by_target = defaultdict(list)
    reservation_by_id = {row["id"]: row for row in reservations}
    pair_by_market = {}
    for pair in pairs:
        pair_by_market[pair["marketplace_user_id"]] = pair["pms_guest_id"]
    for reservation_id in rewrites:
        reservation = reservation_by_id[reservation_id]
        by_target[pair_by_market[reservation["external_guest_id"]]].append(reservation_id)

    updated = 0
    for pms_guest, ids in by_target.items():
        for offset in range(0, len(ids), 50):
            chunk = ids[offset : offset + 50]
            crm.request(
                "PATCH",
                "/rest/v1/pms_reservations",
                {
                    "id": f"in.({','.join(chunk)})",
                    "account_id": f"eq.{ACCOUNT_ID}",
                    "external_guest_id": f"eq.{reservation_by_id[chunk[0]]['external_guest_id']}",
                },
                body={"external_guest_id": pms_guest},
                prefer="return=minimal",
            )
            updated += len(chunk)

    retired = 0
    for marketplace, pms_guest in retire.items():
        crm.request(
            "PATCH",
            "/rest/v1/pms_contact_external_identities",
            {
                "account_id": f"eq.{ACCOUNT_ID}",
                "pms_integration_id": f"eq.{INTEGRATION_ID}",
                "external_guest_id": f"eq.{marketplace}",
                "canonical_external_guest_id": "is.null",
            },
            body={"canonical_external_guest_id": pms_guest},
            prefer="return=minimal",
        )
        retired += 1

    print(json.dumps({"updated_reservations": updated, "retired_marketplace_maps": retired}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
