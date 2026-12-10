# Security Specification — Portfolio Global Appreciation Counter

## 1. Data Invariants
1. **Single Public Counter Document**: Only the exact document `/portfolioStats/appreciation` may be read, created, or updated. All other paths and collections are denied by default.
2. **Strict Schema Enforcement**: Every write to `/portfolioStats/appreciation` must contain strictly the keys `['count', 'updatedAt']` — no extra or shadow fields are permitted.
3. **Monotonic +1 Increments Only**:
   - On initial creation (`create`), `count` must be an integer equal to `25` (the 24 baseline + 1 initial appreciation).
   - On subsequent updates (`update`), `count` must strictly equal `existing().count + 1` and stay within `[1, 10000000]`.
4. **Server-Authoritative Timestamps**: `updatedAt` must always equal `request.time` (server timestamp). Client-forged timestamps are rejected.
5. **No Collection Scraping or Deletion**: `list` and `delete` operations are unconditionally denied (`if false`).
6. **Zero PII Exposure**: No emails, phone numbers, IP addresses, or user profiles are stored in Firestore.

## 2. The "Dirty Dozen" Adversarial Payloads (Must All Return `PERMISSION_DENIED`)
1. **Shadow Field Injection on Create**: `{ "count": 25, "updatedAt": "<SERVER_TIME>", "isAdmin": true }`
2. **Shadow Field Injection on Update**: `{ "count": 26, "updatedAt": "<SERVER_TIME>", "verified": true }`
3. **Arbitrary Count Inflation on Update**: `{ "count": 999999, "updatedAt": "<SERVER_TIME>" }` (jumping more than +1)
4. **Count Decrement / Reset Attack**: `{ "count": 0, "updatedAt": "<SERVER_TIME>" }`
5. **Type Poisoning (String Count)**: `{ "count": "26", "updatedAt": "<SERVER_TIME>" }`
6. **Type Poisoning (Float Count)**: `{ "count": 25.5, "updatedAt": "<SERVER_TIME>" }`
7. **Forged Client Timestamp**: `{ "count": 26, "updatedAt": "2020-01-01T00:00:00Z" }`
8. **Missing Required Field (`updatedAt`)**: `{ "count": 26 }`
9. **Document ID Poisoning**: Creating `/portfolioStats/arbitrary_doc_123` or a 1.5KB junk document ID
10. **Collection Enumeration (`list`)**: Querying `/portfolioStats` collection without single-document `get`
11. **Destructive Delete**: Deleting `/portfolioStats/appreciation`
12. **Unlisted Collection Write**: Writing to `/users/attacker` or `/admin/config` (caught by global deny-all catch-all)
