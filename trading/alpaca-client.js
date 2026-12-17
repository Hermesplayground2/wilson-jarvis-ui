/* Alpaca paper trading client for Wilson HUD */
class AlpacaClient {
  constructor(apiKey, secretKey, paper = true) {
    this.base = paper ? 'https://paper-api.alpaca.markets' : 'https://api.alpaca.markets';
    this.dataBase = 'https://data.alpaca.markets';
    this.headers = {
      'APCA-API-KEY-ID': apiKey,
      'APCA-API-SECRET-KEY': secretKey,
      'Content-Type': 'application/json'
    };
  }

  async request(method, path, body) {
    const res = await fetch(this.base + path, {
      method,
      headers: this.headers,
      body: body ? JSON.stringify(body) : undefined
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    return res.json();
  }

  async dataRequest(method, path, body) {
    const res = await fetch(this.dataBase + path, {
      method,
      headers: this.headers,
      body: body ? JSON.stringify(body) : undefined
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`${res.status} ${text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180)}`);
    }
    return res.json();
  }

  // Account
  getAccount() { return this.request('GET', '/v2/account'); }
  getPositions() { return this.request('GET', '/v2/positions'); }

  // Orders
  getOrders(status = 'open') { return this.request('GET', `/v2/orders?status=${status}&limit=50`); }
  placeOrder(order) { return this.request('POST', '/v2/orders', order); }
  cancelOrder(id) { return this.request('DELETE', `/v2/orders/${id}`); }
  cancelAllOrders() { return this.request('DELETE', '/v2/orders'); }

  // Market data. Free paper keys are IEX; omitting feed asks for SIP and 403s.
  // These calls still need a key. The Trading pane quotes come from CNBC, not here.
  getLatestQuotes(symbols) {
    const params = new URLSearchParams({ symbols: symbols.join(','), feed: 'iex' });
    return this.dataRequest('GET', '/v2/stocks/quotes/latest?' + params);
  }
  getLatestBars(symbols, timeframe = '1Min') {
    const params = new URLSearchParams({ symbols: symbols.join(','), timeframe, feed: 'iex' });
    return this.dataRequest('GET', '/v2/stocks/bars/latest?' + params);
  }
  getBars(symbol, timeframe, start, end, limit = 100) {
    const params = new URLSearchParams({ timeframe, limit: String(limit) });
    if (start) params.set('start', start);
    if (end) params.set('end', end);
    return this.dataRequest('GET', `/v2/stocks/${symbol}/bars?${params}`);
  }

  // Trade-update socket (account events). This is not a quote feed.
  // Public quotes use CNBC. Market-data streaming, if a key is added later, is
  // wss://stream.data.alpaca.markets/v2/iex — not this URL.
  connectStream(onMessage, onOpen, onClose) {
    const ws = new WebSocket('wss://paper-api.alpaca.markets/stream');
    ws.onopen = () => {
      ws.send(JSON.stringify({
        action: 'auth',
        key: this.headers['APCA-API-KEY-ID'],
        secret: this.headers['APCA-API-SECRET-KEY']
      }));
      if (onOpen) onOpen();
    };
    ws.onmessage = (e) => {
      try { onMessage(JSON.parse(e.data)); } catch {}
    };
    ws.onclose = () => { if (onClose) onClose(); };
    return ws;
  }

  subscribe(ws, channels) {
    ws.send(JSON.stringify({ action: 'subscribe', ...channels }));
  }
}

// Export for module use
if (typeof module !== 'undefined') module.exports = AlpacaClient;
if (typeof window !== 'undefined') window.AlpacaClient = AlpacaClient;
