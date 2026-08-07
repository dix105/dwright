---
name: linkedin
description: LinkedIn navigation and rate-sensitive browsing rules.
autoInject:
  url: [linkedin.com]
  keywords: [linkedin, connection, recruiter]
---
# LinkedIn

## Rate discipline — read this first

LinkedIn profiles browsing behaviour aggressively and restricts accounts that view
many profiles quickly. Treat every profile view as expensive.

- Never open profiles in parallel. Strictly serial, with human-scale gaps.
- Keep a session to a modest number of profile views, then stop.
- Search result pages are cheaper than profile pages; extract what you can from them.
- A restriction usually arrives as a soft block (login wall, "unusual activity") long
  before an outright ban. Treat the first sign as a stop signal, not a retry signal.

## Canonical URLs

- Profile: `https://www.linkedin.com/in/{publicIdentifier}/`
- Recent activity: `https://www.linkedin.com/in/{publicIdentifier}/recent-activity/all/`
- Company: `https://www.linkedin.com/company/{slug}/`
- People search: `https://www.linkedin.com/search/results/people/?keywords={q}`
- Content search: `https://www.linkedin.com/search/results/content/?keywords={q}`
- My network invitations: `https://www.linkedin.com/mynetwork/invitation-manager/`

## Working style

- The feed is infinite-scroll; scroll in small increments and snapshot between them.
- Prefer the search results page for gathering names/headlines in bulk.
- Content is lazy-loaded — after scrolling, re-snapshot before acting on any ref.
