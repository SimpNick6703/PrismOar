# PrismOar

PrismOar is an interactive skill-learning workspace pairing natural conversation with calibrated decision graphs and on-demand, branchable Git document snapshots.

## Public Routes
- `/` - Interactive landing page and starter previews
- `/privacy` - Privacy policy
- `/terms` - Terms of service
- `/starters/*.json` - Curated developer and system-design starter bundles

## API Policy
- `/api/*` and `/auth/*` require authentication (except `GET /api/health` and `GET /auth/providers`).
- Exported bundles are strictly limited to UTF-8 text and documentation files (`.md`, `.json`, `.txt`, `.log`, `.diff`).
