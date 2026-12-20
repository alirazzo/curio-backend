# Curio backend

Collects articles from 570+ RSS feeds, PubMed and NASA, ranks them, and serves them to the
[Curio app](https://github.com/alirazzo/curio-frontend).

## Run locally

```sh
npm install
npm run dev          # http://localhost:3001
npm test             # unit tests
npm run lint
```

Environment variables are all optional — see [`.env.example`](.env.example).

## How it works

| File | What it does |
|---|---|
| `sources.js` | The curated library: feed URL, topic, reliability score, editorial stance. |
| `sources-core.js` | Hand-checked feeds, including every French and Arabic source. |
| `lib/catalogue.js` | Merges both lists, maps their categories onto the app's 9 topics, drops duplicates and feeds marked dead. |
| `lib/fetchers.js` | RSS, PubMed and NASA fetchers, article images (`og:image`), per-feed health tracking. |
| `lib/feed.js` | Builds a ranked *pool* per topic/language, caches it 15 min and refreshes it in the background. |
| `server.js` | HTTP API, CORS, rate limiting. |

**Ranking:** recency (55%), source reliability (30%) and a little randomness (15%), then spread out
so the same source never appears twice within a few cards and no source has more than 3 items.

**Images:** the feed's own image, else the article page's `og:image`, else (if `PIXABAY_KEY` is set) a
topic stock photo, else the app shows its topic icon.

**Feed health:** a feed that fails 3 times in a row is skipped for 6 hours. `GET /health/feeds` lists
failing feeds. To check every feed and permanently skip dead ones:

```sh
npm run check-feeds -- --write   # writes feed-status.json; commit it
```

Or on GitHub (works from a phone): **Actions → Check feeds → Run workflow**. It also runs every
Monday and commits `feed-status.json` when the results change; Render then redeploys with dead
feeds skipped.

## API

`GET /api/feed`

| Param | Values | Default |
|---|---|---|
| `category` | `all` or one of the 9 topic ids | `all` |
| `topics` | comma-separated topic ids (with `category=all`) | all topics |
| `lang` | `all`, `en`, `fr`, `ar` | `all` |
| `offset`, `limit` | paging; `limit` ≤ 60 | `0`, `20` |
| `seed` | any integer: a different but repeatable order (use a new one on refresh, the same one while paging) | none |

Returns `{ items, count, total, offset, nextOffset, version, category, lang }`. `nextOffset` is `null`
on the last page. When `version` changes, the pool was rebuilt.

`GET /api/sources` — source counts per topic and language. `GET /health` — status.

## Deploy (Render)

Start command `npm start`, Node 20+. The free plan sleeps after 15 minutes idle;
`.github/workflows/keep-alive.yml` pings `/health` every 10 minutes to prevent that
(set the `BACKEND_URL` repository variable if your URL differs).
