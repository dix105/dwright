---
name: github
description: GitHub navigation, search syntax, and keyboard-driven workflow.
autoInject:
  url: [github.com]
  keywords: [github, pull request, repo, issue]
---
# GitHub

## Canonical URLs

Prefer constructing URLs over clicking through the UI — they are stable and skip
several page loads.

- New issue: `https://github.com/{owner}/{repo}/issues/new`
- New PR from a branch: `https://github.com/{owner}/{repo}/compare/{base}...{head}`
- File at a ref: `https://github.com/{owner}/{repo}/blob/{ref}/{path}`
- Raw file (no HTML at all): `https://raw.githubusercontent.com/{owner}/{repo}/{ref}/{path}`
- Commits on a branch: `https://github.com/{owner}/{repo}/commits/{ref}`
- PR files tab: `https://github.com/{owner}/{repo}/pull/{n}/files`
- Releases: `https://github.com/{owner}/{repo}/releases/latest`

## Prefer the API over the page

For reading, the REST API is faster, structured, and does not break on redesign:

- `https://api.github.com/repos/{owner}/{repo}` — metadata
- `https://api.github.com/repos/{owner}/{repo}/git/trees/HEAD?recursive=1` — full file tree
- `https://api.github.com/repos/{owner}/{repo}/git/blobs/{sha}` — file contents (base64)
- `https://api.github.com/search/issues?q=repo:{owner}/{repo}+{query}`

Reserve the browser for things the API does not expose (rendered diffs, Actions logs UI).

## Search syntax

- `repo:owner/name path:src extension:ts foo` — scope by repo and file type
- `org:name language:go stars:>100`
- `is:pr is:open review-requested:@me`
- `is:issue label:bug -label:wontfix`

## Keyboard shortcuts

- `s` or `/` — focus search
- `t` — file finder (fastest way into a file)
- `l` — jump to line
- `b` — blame view
- `y` — canonicalise URL to the current commit SHA (permalink)
- `.` — open the repo in github.dev editor
- `g` then `c` — code tab; `g` then `i` — issues; `g` then `p` — pull requests

## Notes

- The file finder (`t`) beats navigating the tree click by click.
- `y` before copying a link gives a permalink that will not drift.
