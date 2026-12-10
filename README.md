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

GitHub Pages serves the default branch. Merging there publishes the page. Reopen the home-screen icon once so the new service worker (`wilson-jarvis-v7`) replaces the old cache.

