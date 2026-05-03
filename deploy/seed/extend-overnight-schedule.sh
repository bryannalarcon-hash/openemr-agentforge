#!/usr/bin/env bash
#
# Extend admin's appointment schedule to cover overnight + weekends.
#
# The original `7c3e7e4c5 feat(seed)` commit baked 80 weekday 9-5
# appointments into the seed dump (2026-05-04 → 2026-05-15). That left
# overnight gaps + weekends + post-window dates uncovered, so the
# scheduled-patient feature could only be exercised during business
# hours on weekdays inside that two-week window.
#
# This script tops up coverage to 24h/day from today through 2026-05-22,
# inclusive. Idempotent — slots that already exist (matched on
# (date, startTime, aid=1)) are skipped.
#
# Usage (from repo root):
#   bash deploy/seed/extend-overnight-schedule.sh
#
# Mapping is deterministic: the Nth slot inserted maps to patient pid
# ((N + 1000) mod 33) + 1, so re-runs produce the same patient/slot
# assignments. The pid offset (1000) avoids colliding with the
# original commit's slot→patient ordering.

set -euo pipefail

CONTAINER="${MYSQL_CONTAINER:-development-easy-mysql-1}"

if ! docker ps --format '{{.Names}}' | grep -q "^${CONTAINER}$"; then
    echo "MySQL container '${CONTAINER}' not running. Set MYSQL_CONTAINER if it has a different name." >&2
    exit 1
fi

SQL=$(python3 - <<'PY'
from datetime import date, timedelta

EXISTING_DATES = set()
d = date(2026, 5, 4)
while d <= date(2026, 5, 15):
    if d.weekday() < 5:
        EXISTING_DATES.add(d)
    d += timedelta(days=1)

START = date(2026, 5, 3)
END = date(2026, 5, 22)
slot_idx = 1000  # offset so we don't collide with original 80-slot ordering

print("START TRANSACTION;")
print("SET @title = 'Auto-fill check-up overnight';")

d = START
while d <= END:
    is_weekend = d.weekday() >= 5
    if is_weekend or d not in EXISTING_DATES:
        # No existing 9-16 weekday block — fill 24h.
        hours = list(range(0, 24))
    else:
        # Existing covers 9-16 weekdays — fill the gaps.
        hours = list(range(0, 9)) + list(range(17, 24))

    for h in hours:
        pid = (slot_idx % 33) + 1
        date_str = d.strftime('%Y-%m-%d')
        start_t = f'{h:02d}:00:00'
        end_t = f'{(h + 1):02d}:00:00' if h < 23 else '23:59:59'
        print(
            "INSERT INTO openemr_postcalendar_events "
            "(pc_catid, pc_multiple, pc_aid, pc_pid, pc_gid, pc_title, pc_time, pc_eventDate, pc_endDate, "
            "pc_duration, pc_recurrtype, pc_recurrspec, pc_recurrfreq, pc_startTime, pc_endTime, pc_alldayevent, "
            "pc_eventstatus, pc_sharing, pc_apptstatus, pc_facility, uuid) "
            f"SELECT 9, 0, 1, {pid}, 0, @title, NOW(), '{date_str}', '0000-00-00', "
            "3600, 0, 'a:1:{s:17:\"event_repeat_freq\";s:0:\"\";}', 0, "
            f"'{start_t}', '{end_t}', 0, 1, 1, '-', 3, UNHEX(REPLACE(UUID(),'-','')) "
            "WHERE NOT EXISTS (SELECT 1 FROM openemr_postcalendar_events "
            f"WHERE pc_aid=1 AND pc_eventDate='{date_str}' AND pc_startTime='{start_t}');"
        )
        slot_idx += 1

    d += timedelta(days=1)

print("COMMIT;")
print(f"-- {slot_idx - 1000} slot inserts attempted (idempotent)")
PY
)

echo "${SQL}" | docker exec -i "${CONTAINER}" mariadb -uroot -proot openemr

echo "Done. Verify with:"
echo "  docker exec ${CONTAINER} mariadb -uroot -proot openemr -e \\"
echo "    \"SELECT pc_eventDate, COUNT(*) AS slots FROM openemr_postcalendar_events \\"
echo "     WHERE pc_aid=1 AND pc_title LIKE 'Auto-fill check-up%' \\"
echo "     GROUP BY pc_eventDate ORDER BY pc_eventDate;\""
