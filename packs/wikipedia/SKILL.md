---
name: wikipedia
description: Wikipedia structured extraction via API and infobox tables.
autoInject:
  url: [wikipedia.org, wikimedia.org]
  keywords: [wikipedia, infobox]
---
# Wikipedia

## Prefer the API for facts

- Summary: `https://en.wikipedia.org/api/rest_v1/page/summary/{Title}`
- Full HTML: `https://en.wikipedia.org/api/rest_v1/page/html/{Title}`
- Wikitext of the lead section:
  `https://en.wikipedia.org/w/api.php?action=query&prop=revisions&titles={Title}&rvprop=content&rvslots=main&format=json&rvsection=0`
- Search: `https://en.wikipedia.org/w/api.php?action=opensearch&search={q}&format=json`

## Infobox extraction from the rendered page

The infobox is a real `<table>`, so read it as label/value rows rather than scraping a
flat text stream — the pairing is preserved and stays correct:

```js
const facts = await s.q.table('table.infobox tr');
// { 'Mean radius': '3389.5±0.2 km[b][6][7]', 'Surface gravity': '3.72076 m/s2 ...' }
```

Values carry citation markers like `[6]`; strip them with `/\[[a-z0-9]+\]/gi` when
you need clean numbers.

## Useful selectors

- Lead paragraphs: `//div[contains(@class,"mw-content-ltr")]/p[position()<=2]` (XPath)
- Article links only: `#bodyContent a[href^="/wiki/"]`
- Section headings: `.mw-heading h2, .mw-heading h3`
