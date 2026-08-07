---
name: youtube
description: YouTube data access without rendering the site.
autoInject:
  url: [youtube.com, youtu.be]
  keywords: [youtube, video transcript, video comments]
---
# YouTube

## Prefer endpoints over the page

Rendering youtube.com costs a heavy JS app, autoplaying media, and unstable DOM.
For data, go straight to endpoints:

- oEmbed metadata (no auth, no key):
  `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v={id}&format=json`
- Timed text / transcript tracks:
  `https://www.youtube.com/api/timedtext?type=list&v={id}` (list languages)
  `https://www.youtube.com/api/timedtext?lang={lang}&v={id}` (fetch a track)
- Thumbnail: `https://img.youtube.com/vi/{id}/maxresdefault.jpg`

## URL forms that all carry the same video id

`youtube.com/watch?v={id}`, `youtu.be/{id}`, `youtube.com/shorts/{id}`,
`youtube.com/live/{id}`, `youtube.com/embed/{id}` — normalise to the id first.

## Parallelism

Unlike search engines, these endpoints are not timing-profiled in normal use;
fetching metadata, transcript, and comments concurrently is fine.

## Keyboard shortcuts (when the player is genuinely needed)

- `k` play/pause, `j`/`l` seek -10s/+10s, `f` fullscreen, `m` mute
- `,` / `.` frame-step while paused
- `0`-`9` jump to 0%-90% of the video
