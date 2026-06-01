# Deployment Decision

## Selected Platform
- **Cloudflare Pages + Functions**

## Reasons
- Fast global edge delivery for static assets.
- Functions can host the current `/api/v1` endpoints with minimal operational cost.
- Easy custom domain and SSL management once DNS is configured.
- Works well for frontend-heavy workloads and progressive backend expansion.

## Staging/Production Strategy
- `stg.<domain>`: staging branch deploy
- `<domain>`: production deploy from `main`

## User-Required Actions
- Acquire and configure custom domain.
- Point DNS records to Cloudflare.
- Verify SSL mode and certificate issuance.

## Agent-Implemented Scope
- CI workflow template
- Environment split template
- Runtime API/server implementation for local and deployment parity
