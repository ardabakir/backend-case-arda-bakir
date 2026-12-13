# Verification run (brief's "Verification flow")

Run by hand on 2026-12-12 at 23:19 UTC (2026-12-13 local time) against the compose stack (`docker compose up -d --build --wait`: Node 24.24.0, PostgreSQL 17.12, Redis 7.4.12; Redis DB 0 empty at the start). Every step uses a new `X-User-Id`; `$RUN` (`231906`) keeps prompts and users unique per run. "Quota used" is read from Postgres: the user's non-cached rows for today (UTC), which is what the quota check counts.

The script needs `curl`, `jq` and the running compose stack; run it from the repository root (it reads quota with `docker compose exec`). Step 6 writes its id lists to a temporary folder and deletes it at the end. Every step can also be run on its own (after the `API`/`RUN`/`post`/`used` lines): prompts carry `$RUN`, so a re-run never hits an earlier run's cache, and step 6 caches its own prompts before re-sending them. The run recorded below used an earlier version of steps 1, 2 and 6 (a bare `merhaba`, and step 6 re-sending step 2's prompts); the behaviour checked is the same.

## Commands

```bash
API=http://localhost:3000/v1/generations
RUN=$(date -u +%H%M%S)

post() { # user prompt
  curl -s -w '  -> HTTP %{http_code} in %{time_total}s\n' -X POST "$API" \
    -H "X-User-Id: $1" -H 'Content-Type: application/json' \
    --data "{\"prompt\":\"$2\"}"
}
used() { # quota used = the user's non-cached rows today
  docker compose exec -T postgres psql -U app -d app -tAc \
    "SELECT count(*) FROM generations WHERE user_id = '$1' AND cached = false AND quota_day = (now() AT TIME ZONE 'UTC')::date"
}

# Step 1
U=verify-1-$RUN
post $U "merhaba $RUN";    echo "quota used: $(used $U)"
post $U "MERHABA $RUN";    echo "quota used: $(used $U)"

# Step 2
U=verify-2-$RUN
for i in 1 2 3 4 5 6; do post $U "prompt $i $RUN"; done
echo "quota used: $(used $U)"
post $U "PROMPT 1 $RUN";   echo "quota used: $(used $U)"   # cached by this step's first request

# Step 3
U=verify-3-$RUN
post $U 'error deneme';   echo "quota used: $(used $U)"

# Step 4
U=verify-4-$RUN
post $U 'timeout deneme'; echo "quota used: $(used $U)"

# Step 5
U=verify-5-$RUN
seq 1 10 | xargs -P 10 -I{} curl -s -o /dev/null -w '%{http_code}\n' -X POST "$API" \
  -H "X-User-Id: $U" -H 'Content-Type: application/json' \
  --data "{\"prompt\":\"parallel {} $RUN\"}" | sort | uniq -c
echo "quota used: $(used $U)"

# Step 6: 5 new generations, then 6 cached hits sent at once (so some rows share a createdAt)
U=verify-6-$RUN
for i in 1 2 3 4 5; do post $U "history $i $RUN" >/dev/null; done
printf '%s\n' "HISTORY 1 $RUN" "HISTORY 2 $RUN" "HISTORY 3 $RUN" "HISTORY 4 $RUN" "HISTORY 5 $RUN" "History 1 $RUN" |
  xargs -P 6 -I{} curl -s -o /dev/null -w '%{http_code} ' -X POST "$API" \
  -H "X-User-Id: $U" -H 'Content-Type: application/json' --data '{"prompt":"{}"}'; echo
docker compose exec -T postgres psql -U app -d app -tAc \
  "SELECT count(*), count(DISTINCT created_at) FROM generations WHERE user_id = '$U'"
TMP=$(mktemp -d)
curl -s "$API?limit=100" -H "X-User-Id: $U" | jq -r '.items[].id' > "$TMP/full.txt"
: > "$TMP/paged.txt"; CURSOR=""; PAGES=0
while :; do
  URL="$API?limit=2"; [ -n "$CURSOR" ] && URL="$URL&cursor=$CURSOR"
  PAGE=$(curl -s "$URL" -H "X-User-Id: $U")
  echo "$PAGE" | jq -r '.items[].id' >> "$TMP/paged.txt"
  PAGES=$((PAGES+1))
  CURSOR=$(echo "$PAGE" | jq -r '.nextCursor // empty')
  [ -z "$CURSOR" ] && break
done
echo "pages: $PAGES, full: $(wc -l < "$TMP/full.txt"), paged: $(wc -l < "$TMP/paged.txt"), unique paged: $(sort -u "$TMP/paged.txt" | wc -l)"
diff "$TMP/full.txt" "$TMP/paged.txt" && echo "paged list == full list (same ids, same order)"
rm -r "$TMP"
```

## Results

| Step | Expected | Result |
|---|---|---|
| 1. `merhaba`, then `MERHABA` | 201 `cached:false`, then 201 `cached:true`, quota unchanged | 201 `cached:false` (0.35 s), quota used 1; then 201 `cached:true`, `result` "Sonuç: merhaba" (0.006 s), quota used still 1 |
| 2. 5 different prompts, a 6th, then a cached prompt | 5 × 201, 429, then 201 `cached:true` | 5 × 201 `cached:false` (about 0.32 s each), 6th → 429 `{"error":"quota_exceeded"}` (0.013 s, no provider call), quota used 5; then `merhaba` → 201 `cached:true` (0.005 s), quota used still 5 |
| 3. `error deneme` | 502, quota unchanged | 502 `{"error":"provider_error"}` after 0.32 s; quota used 0 |
| 4. `timeout deneme` | 504 after about 3 s, quota unchanged | 504 `{"error":"provider_timeout"}` after **3.01 s**; quota used 0 |
| 5. 10 parallel (`xargs -P 10`) | 5 × 201, 5 × 429 | **5 × 201, 5 × 429**; quota used 5 |
| 6. History with `limit=2` | no duplicates or gaps | 11 rows (8 distinct `created_at` values, so some rows share one); 6 pages; 11 ids paged, 11 unique, identical in content and order to a single `limit=100` read |

Afterwards no `pending` rows were left for any of the `verify-*` users (users 3 and 4 have no rows at all: the failed calls released their reservations).

Raw output of steps 1–2:

```
{"id":"d3c3ee75-cd2f-4842-968e-fbbd84baba62","prompt":"merhaba","result":"Sonuç: merhaba","cached":false,"createdAt":"2026-12-12T23:19:07.101Z"}  -> HTTP 201 in 0.349414s
quota used: 1
{"id":"8a77979f-86ee-4bc3-9496-7aa021f5c579","prompt":"MERHABA","result":"Sonuç: merhaba","cached":true,"createdAt":"2026-12-12T23:19:07.260Z"}  -> HTTP 201 in 0.005598s
quota used: 1
{"id":"70187fa8-6e7a-4964-8bb1-0b348f702155","prompt":"prompt 1 231906","result":"Sonuç: prompt 1 231906","cached":false,"createdAt":"2026-12-12T23:19:07.707Z"}  -> HTTP 201 in 0.319112s
{"id":"216eec5f-5fde-4125-87cf-dd038caee7b8","prompt":"prompt 2 231906","result":"Sonuç: prompt 2 231906","cached":false,"createdAt":"2026-12-12T23:19:08.048Z"}  -> HTTP 201 in 0.317140s
{"id":"185dcf46-0929-458b-8ced-d10801943cdf","prompt":"prompt 3 231906","result":"Sonuç: prompt 3 231906","cached":false,"createdAt":"2026-12-12T23:19:08.389Z"}  -> HTTP 201 in 0.320408s
{"id":"c3bfac99-abe9-4aeb-bc14-9c7e335f4c9b","prompt":"prompt 4 231906","result":"Sonuç: prompt 4 231906","cached":false,"createdAt":"2026-12-12T23:19:08.730Z"}  -> HTTP 201 in 0.317902s
{"id":"9fb2bab7-4cb6-436e-b171-d4d9bce10322","prompt":"prompt 5 231906","result":"Sonuç: prompt 5 231906","cached":false,"createdAt":"2026-12-12T23:19:09.073Z"}  -> HTTP 201 in 0.321464s
{"error":"quota_exceeded"}  -> HTTP 429 in 0.012538s
quota used: 5
{"id":"6d46d714-7dea-444c-bad4-4f98c569a214","prompt":"merhaba","result":"Sonuç: merhaba","cached":true,"createdAt":"2026-12-12T23:19:09.263Z"}  -> HTTP 201 in 0.005012s
quota used: 5
```

## Automated tests

`npm test` (same day, same stack): **15 test files, 277 tests passed** in 0.94 s.
