# PrismOar

PrismOar is an interactive skill-learning workspace pairing natural conversation with calibrated decision graphs and on-demand, branchable Git document snapshots.

- Live URL: https://prismoar.simpnick6703.dpdns.org
- Repository: https://github.com/SimpNick6703/PrismOar

## Public Routes
- `/` - Interactive landing page and starter previews
- `/workspace` - Interactive learning map, starter graph and notes preview, and conversation workspace
- `/diff` - Split diff viewer
- `/privacy` - Privacy policy
- `/terms` - Terms of service
- `/starters/outage-root-cause-lab.json` - Outage Root-Cause Lab starter bundle
- `/starters/system-design-tradeoffs.json` - System Design Tradeoff Graph starter bundle
- `/starters/auth-edge-security.json` - Auth & Edge Security Walkthrough starter bundle

## API Policy
- `/api/*` and `/auth/*` require authentication (except `GET /api/health` and `GET /auth/providers`).
- Exported bundles are strictly limited to UTF-8 text and documentation files (`.md`, `.json`, `.txt`, `.log`, `.diff`).
