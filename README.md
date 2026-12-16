# wilson-jarvis-ui

<a href="https://github.com/sponsors/Hermesplayground2"><img src="https://img.shields.io/badge/Sponsor-%F0%9F%A7%A0-black?style=for-the-badge&logo=github" alt="Sponsor" style="max-width:100%;"></a>

## Voice call

The Voice pane is a hands-free call to the PC voice server (Vision and Jarvis). One tap on Start, then just talk. The phone key, tunnel URL and ntfy topic are saved in the browser only. Do not commit them.

Open this once on the phone. Any subset of `k`, `u` and `t` works. Values can be plain or `encodeURIComponent`'d. They are read from the fragment, never the query string, then removed from the address bar:

```
https://hermesplayground2.github.io/wilson-jarvis-ui/index.html#pane-call&k=YOUR_KEY&u=https%3A%2F%2FYOUR-TUNNEL.trycloudflare.com&t=YOUR_NTFY_TOPIC
```

- `k` — phone key, sent only as the `X-Jarvis-Key` header
- `u` — voice server origin (`https://….trycloudflare.com`)
- `t` — ntfy.sh topic whose latest message is the current tunnel URL

The same three fields are under Voice → Setup, with Test connection. When a request to the saved URL fails, the page reads `https://ntfy.sh/<topic>/json?poll=1&since=24h`, takes the last message that is an https URL, and retries once.

## Cloud

The Cloud tab is the Nextcloud library on the home PC. It uses the same phone key and server URL as Voice. Status, folders, uploads, and new folders go through `/api/cloud/*`. A download is fetched in the page and saved as a file, because `X-Jarvis-Key` cannot be sent from a plain link. Uploads land in the open folder (50 MB max). If that name is already there, the phone asks before replacing it. There is no delete control.

## Trading

The Trading tab loads live quotes in the browser. Prices for SLV, PAAS.TO, SPCX and RUM, plus the S&P 500, Nasdaq Composite and VIX, come from the public CNBC quote endpoint, which allows cross-origin reads. If that feed is down, the page tries Yahoo's chart endpoint through `https://proxy.cors.dev/` (no key). If both are unreachable, the four watchlist names fall back to `data/watchlist.json` and the timestamp says the file has no quote time.

That JSON file is the Home watchlist. `scripts/jarvis_ui_refresh.py` (and `scripts/fetch_prices.py`) on the PC rewrite it and can push to this repo. The Trading tab does not wait on that script. No PC-side change is required for the live tape.

Alpaca paper trading is optional. Keys stay in the phone's local storage and are never committed. The signup link is `https://app.alpaca.markets/signup`. Account, positions and orders are the only calls that need those keys. Public quotes do not.

GitHub Pages serves the default branch. Merging there publishes the page. Reopen the home-screen icon once so the new service worker (`wilson-jarvis-v13`) replaces the old cache.

