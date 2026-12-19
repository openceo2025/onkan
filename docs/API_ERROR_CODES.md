# API Error Model

## Standard Format

```json
{
  "error": {
    "code": "INVALID_REQUEST",
    "message": "song_id is required",
    "details": {
      "field": "song_id"
    }
  }
}
```

## Error Codes

| code | status | meaning | client action |
|---|---|---|---|
| `INVALID_REQUEST` | 400 | request parameter/body is invalid | fix payload and retry |
| `UNAUTHORIZED` | 401 | auth is missing or invalid | re-login / refresh token |
| `FORBIDDEN` | 403 | access denied | show permission error |
| `CONTENT_LOCKED` | 403 | paid content not available for current user | show paywall |
| `SONG_NOT_FOUND` | 404 | target song does not exist | refresh list |
| `SESSION_NOT_FOUND` | 404 | target session does not exist | recreate session |
| `NOT_FOUND` | 404 | route not found | check endpoint |
| `FILE_NOT_FOUND` | 404 | static resource not found | fallback UI |
| `RATE_LIMITED` | 429 | request rate too high | exponential backoff |
| `BILLING_NOT_CONFIGURED` | 501 | Stripe not configured | operator action required |
| `INTERNAL_ERROR` | 500 | unexpected server exception | retry / report issue |

## Mapping Rules
- Validation errors must include a machine-readable field in `details`.
- Client should treat unknown `error.code` as recoverable and display generic message.
- Frontend logs all non-2xx responses to `/api/v1/client-errors` with context.
