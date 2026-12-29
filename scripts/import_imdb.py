
#!/usr/bin/env python3
"""Weekly import of IMDb season ratings into the Season Club sheet.

1. Asks the Apps Script API for the club's shows and their IMDb IDs.
2. Streams IMDb's public, non-commercial episode and ratings datasets.
3. Averages the episode ratings for each season of each club show.
4. Posts the averages to the API's importRatings action.

Needs two environment variables: API_URL (the web app URL ending in /exec)
and IMPORT_TOKEN (the same value stored in Apps Script Script Properties).
Uses only the Python standard library, so there is nothing to install.
"""
import csv
import gzip
import io
import json
import os
import urllib.request

DATASETS = "https://datasets.imdbws.com/"
EPISODES = "title.episode.tsv.gz"   # tconst, parentTconst, seasonNumber, episodeNumber
RATINGS = "title.ratings.tsv.gz"    # tconst, averageRating, numVotes
BATCH = 200


def api_get(api_url, action):
    with urllib.request.urlopen(f"{api_url}?action={action}", timeout=60) as resp:
        payload = json.load(resp)
    if "error" in payload:
        raise RuntimeError(payload["error"])
    return payload["data"]


def api_post(api_url, body):
    req = urllib.request.Request(
        api_url,
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "text/plain;charset=utf-8"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=120) as resp:
        payload = json.load(resp)
    if "error" in payload:
        raise RuntimeError(payload["error"])
    return payload["data"]


def stream_tsv(name):
    """Yield rows from a gzipped IMDb TSV file without loading it all into memory."""
    with urllib.request.urlopen(DATASETS + name, timeout=600) as resp:
        with gzip.GzipFile(fileobj=resp) as gz:
            text = io.TextIOWrapper(gz, encoding="utf-8", newline="")
            yield from csv.DictReader(text, delimiter="\t", quoting=csv.QUOTE_NONE)


def main():
    api_url = os.environ["API_URL"]
    token = os.environ["IMPORT_TOKEN"]

    shows = api_get(api_url, "shows")
    wanted = {s["imdb_id"]: s["id"] for s in shows if s.get("imdb_id")}
    print(f"Club shows with IMDb IDs: {len(wanted)}")
    if not wanted:
        return

    # Episode tconst -> (show id, season number), for club shows only.
    episodes = {}
    for row in stream_tsv(EPISODES):
        show_id = wanted.get(row["parentTconst"])
        if show_id is None:
            continue
        season = row["seasonNumber"]
        if not season.isdigit() or int(season) < 1:  # skip specials and unknowns
            continue
        episodes[row["tconst"]] = (show_id, int(season))
    print(f"Episodes matched: {len(episodes)}")

    # (show id, season) -> [sum of ratings, count]
    totals = {}
    for row in stream_tsv(RATINGS):
        key = episodes.get(row["tconst"])
        if key is None:
            continue
        total = totals.setdefault(key, [0.0, 0])
        total[0] += float(row["averageRating"])
        total[1] += 1

    ratings = [
        {"show_id": show_id, "season_number": season, "imdb_rating": round(total / count, 1)}
        for (show_id, season), (total, count) in sorted(totals.items())
    ]
    print(f"Seasons with ratings: {len(ratings)}")

    updated = added = 0
    for i in range(0, len(ratings), BATCH):
        result = api_post(api_url, {
            "action": "importRatings",
            "token": token,
            "ratings": ratings[i:i + BATCH],
        })
        updated += result["updated"]
        added += result["added"]
    print(f"Done. Updated {updated} rows, added {added} rows.")


if __name__ == "__main__":
    main()
