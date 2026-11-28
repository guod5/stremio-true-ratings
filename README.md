# True Ratings (IMDb + Rotten Tomatoes) for Stremio

Shows three scores at the top of the stream list for every movie and TV episode:

- **IMDb** rating and vote count, from IMDb's own official daily data files, so it matches imdb.com. TV episodes show the episode's own rating plus the show's overall rating.
- **Rotten Tomatoes Critics** (Tomatometer) and **Audience** (Popcornmeter), read straight from the title's rottentomatoes.com page. Tap the tile to open the RT page.

## Install

Open this repo's GitHub Pages site and copy the link it shows into the search bar on Stremio's Add-ons page:

```
https://guod5.github.io/stremio-true-ratings/manifest.json
```

Then drag the add-on to the top of your add-on list (Stremio Add-ons page, or stremio-addon-manager) so the ratings appear above your stream results.

## How it stays current

GitHub Actions runs `build.js` every 6 hours. Nothing runs on your computer and there are no API keys.

1. Downloads IMDb's daily ratings files.
2. Links IMDb titles to Rotten Tomatoes pages through Wikidata, or by searching RT when Wikidata has no link.
3. Re-checks RT scores on a schedule: anything that appeared on RT in the last three weeks is checked every run (every 6 hours), the rest of this year's and last year's titles daily, the last few years weekly, and older titles about every six weeks. Each tile says when it was last checked.
4. Publishes the result to GitHub Pages.

To rebuild right away, go to the Actions tab, pick "Build and publish add-on", and click "Run workflow".

## Limits

- Movies need at least 100 IMDb votes. Shows need at least 1,000 votes to get episode ratings, up to 300,000 episodes total (GitHub Pages size limit). Talk shows, news and game shows are skipped.
- On the first day, RT scores fill in gradually, biggest titles first.
- Titles Rotten Tomatoes hasn't reviewed show only the IMDb tile.
