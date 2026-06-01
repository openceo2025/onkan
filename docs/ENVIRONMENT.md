# Environment Configuration

## Profiles
- `development`
- `staging`
- `production`

## Required Variables
- `PORT` (default: `8080`)
- `ONKAN_ENV` (`development|staging|production`)
- `API_LOG_LEVEL` (`debug|info|warn|error`)

## Billing (future)
- `STRIPE_SECRET_KEY`
- `STRIPE_WEBHOOK_SECRET`

## Example `.env`

```bash
ONKAN_ENV=development
PORT=8080
API_LOG_LEVEL=info
```

## Runtime State File
- Default runtime file: `data/runtime/state.<env>.local.json`
- Override path: `RUNTIME_FILE_PATH`

## Notes
- Billing variables are optional for MVP. If missing, billing endpoints return `BILLING_NOT_CONFIGURED`.
- Staging and production must use distinct runtime state storage.
