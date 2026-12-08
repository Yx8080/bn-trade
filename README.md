# Binance Trading Workbench

Monitor public fills from Binance lead traders, configure futures copy trading, place manual orders, and review the P&L from your own fills in one workspace. The frontend uses Vue 3 and TypeScript. A Node.js service handles account access, strategy execution, and the SQLite ledger.

## Getting started

Use Node.js 22.21 or later in the 22.x series, or Node.js 24.5 or later.

```sh
npm ci
npm run dev
```

Open the local address printed by Vite, which defaults to `http://127.0.0.1:5173`. The app connects to Binance live trading accounts. This README translates the app's Chinese interface labels into English.

1. **Watch lead traders.** Open **Lead Trader Monitor** and select **Binance** or **OKX**. For Binance, enter a futures lead trader's portfolio URL or the numeric ID after `/lead-details/`. For OKX, paste a futures lead trader's profile URL or enter the `uniqueCode` after `/copy-trading/account/`. The OKX monitor reads disclosed perpetual swap positions and up to three months of closing history without account credentials. Quantities are shown in contracts. OKX can delay or withhold fields in the public data. The server retains closed positions in SQLite and replaces current positions after a complete snapshot. [OKX API documentation](https://www.okx.com/docs-v5/en/)
2. **Preview copy trading.** Open **Futures Trading → Copy Trading**. Select lead traders, choose an order sizing rule, and review the leverage and stop loss under **Preview Copy Trading Settings**. Start the strategy from the confirmation dialog once the configured Binance account has verified futures access.
3. **Watch market prices.** Open **Market Quotes** and filter the watchlist by **All**, **Crypto**, or **U.S. Stocks**. Both groups show Binance USDⓈ-M perpetual contracts. The workbench saves additions and removals in SQLite across restarts and imports watchlists saved by earlier versions in the browser. Latest trade prices and times update from the Binance WebSocket once per second.
4. **Place manual orders and review fills.** Open **Futures Trading → Manual Trading** for futures entries. **Execution Status** shows copied positions and pending orders. **P&L** shows verified platform fills, P&L, fees, and exchange account activity.

Open **User Guide** in the sidebar for step-by-step instructions.

## Troubleshooting 502 errors on public data requests

If the monitor reports that the server cannot reach Binance, check whether the machine running the Node.js service can reach Binance and whether your proxy is running. On Windows, the service reads the current user's system proxy rules for the destination. In development, preview, and production, you can set `HTTPS_PROXY` (or `HTTP_PROXY`) and `NO_PROXY` in the project root's `.env.local` file or in the process environment. Explicit proxy settings take precedence. Restart the Node.js service after changing them. When Binance is unreachable, you can still browse SQLite history while the workbench service is running.

## Reviewing lead trader P&L

- **Open Position Monitor** queries the full local history in SQLite and defaults to positions with an open balance. Filter by status, portfolio, or symbol. Scroll to load earlier pages. Expand a position to see its locally recorded opening and closing fills in chronological order.
- **Reported Closing P&L** covers the full local archive for the portfolios on the current watchlist. It sums disclosed P&L from closed positions and the closed portions of positions that remain open, grouped by settlement asset. A closing fill must be attributable to a position and settlement asset to enter the total.
- **Closed Positions** defaults to all tracked portfolios in closing-time order. A row appears when the recorded opening and closing quantities balance for a portfolio, symbol, and direction. You can also select unmatched closing fills in the monitor and archive them manually after confirming the position was fully closed. Manually archived positions show the recorded close price, quantity, and P&L, with the entry price left blank. Prices are weighted by executed quantity. If any closing fill lacks a P&L value, the row shows **Incomplete Disclosure** and any subtotal already disclosed. The public data has no separate fee field.

The server stores guest and account portfolio IDs in SQLite and polls each portfolio for all watchlists that include it. A new or restarted collector looks back up to 24 hours. Collection continues while the server is running, including after you close the browser. Portfolio notes stay in the browser. To register a custom list saved in an older browser-only version, save it again under **Manage Portfolios**. Times are shown in Beijing time (UTC+8).

## Trade email alerts

The Node.js service sends an email for opening and closing orders in a monitored lead portfolio within five minutes of the Binance trade time. This includes position increases and partial closes. The first enablement and each newly monitored portfolio start with a fresh cutoff. The server records delivery attempts and SMTP acceptance in SQLite per recipient. An alert can be retried once while it is still within the five-minute window. Alerts cover the saved server watchlists and continue with the browser closed.

To enable email alerts, add the following to `.env.local` and restart the service. Use SMTP credentials from your mail provider. The sender defaults to the SMTP username. Set `MONITOR_EMAIL_FROM` if your provider uses a different sender address.

```dotenv
MONITOR_EMAIL_TO=recipient@example.com
MONITOR_EMAIL_SMTP_HOST=smtp.example.com
MONITOR_EMAIL_SMTP_PORT=465
MONITOR_EMAIL_SMTP_USER=sender@example.com
MONITOR_EMAIL_SMTP_PASSWORD="your SMTP app password"
```

Port 465 uses implicit TLS. Use port 587 for authenticated SMTP with STARTTLS. Leave `MONITOR_EMAIL_TO` unset to turn off delivery.

To notify several people, separate their addresses with commas, for example `MONITOR_EMAIL_TO=you@qq.com,teammate@example.com`. Each address receives its own copy. Delivery history and retries are tracked per address. A recipient added for the first time receives future alerts.

QQ Mail senders can leave out the host and port. The workbench uses `smtp.qq.com:465` for `@qq.com` senders unless you specify other settings. Use the SMTP authorization code generated in QQ Mail. The same QQ address can be used as both sender and recipient.

```dotenv
MONITOR_EMAIL_TO=your-account@qq.com
MONITOR_EMAIL_SMTP_USER=your-account@qq.com
MONITOR_EMAIL_SMTP_PASSWORD="your QQ Mail SMTP authorization code"
```

After restarting the service, open the local workbench and click **发送测试邮件** beside **成交邮件**. Each configured recipient gets a message labeled **测试** with an opening and a closing example in the same format as live alerts.

## Copy trading and P&L

For each live account, you can select one or more lead traders in a single strategy. The strategy follows new fills from the time it starts. The selected portfolios share order sizing, leverage, and the limit on concurrent positions. The portfolio that triggers the first entry for a symbol controls that position. The strategy skips signals for that symbol from other portfolios while the position is open. Copy trading positions and fill records show the portfolio that triggered them.

The background monitor collects each portfolio's public fills and publishes complete batches to its subscribed strategies. When new entries are paused, the monitor continues collecting for portfolios with positions or orders still under strategy management.

New strategies default to **Fixed Amount**. With 10 USDT of margin per order and 10× leverage, the target notional is 100 USDT. If you select **Fixed Ratio**, the margin for each order is total futures account equity multiplied by the configured percentage. With 1,000 USDT of equity, a 2% allocation, and 10× leverage, the target margin is 20 USDT and the notional is about 200 USDT. The strategy refreshes equity every time it opens or adds to a position. It uses Binance's account-level `totalMarginBalance`, which includes unrealized P&L. For futures accounts in Multi-Assets Mode, the service converts that value to USDT using Binance's USDT/USD index. Order quantities are rounded down to the exchange's quantity step. Trading fees are charged separately.

Expand **Advanced Settings** to configure leverage, entry rules, and position limits. **First Entry Only** follows only the first entry per position. **Auto Add** under **Copy Entry Mode** follows later same-direction entries from the owning portfolio up to the configured count, including the first entry. The concurrent-position limit applies across all selected portfolios and counts symbols.

New strategies default to **Highest Available Leverage**, which selects the maximum for the symbol and projected total position size. **Custom Tiers** sets the target according to the symbol's maximum leverage. Blank or unlisted tiers use the highest available leverage. The service caps the target at the allowed leverage and recalculates quantity at that leverage before checking available USDT margin and exchange order limits. Connected accounts can use **Look Up Leverage Tiers** to inspect a symbol's limits. Earlier strategies may still show their saved notional and leverage settings in the preview.

The strategy trades USDT-margined futures using the Binance account's active position mode. In Hedge Mode, long and short positions can be copied and closed independently on the same symbol, count as one symbol toward the limit, and share leverage. A shared mark-price WebSocket subscribes only to symbols held by the strategy. When the stop-loss threshold is reached, the service verifies the actual position and submits a market order to close the copied quantity. Periodic checks continue if the WebSocket stream is interrupted. Local stop losses require the service to be running, and slippage can push the actual loss past the trigger value. The first time the lead trader closes any part of the corresponding position, the strategy exits its entire copied quantity.

**When a Position Already Exists** defaults to **Skip**. Select **Auto Add** in that setting to allow a first copy entry against an existing same-direction position when fill records verify that it came entirely from manual workbench orders. In Hedge Mode, this setting checks the side being opened. The strategy calculates stop loss using the copied quantity and its average entry price, and requests a close for that quantity. Binance settles using the combined average entry price. The workbench reads realized P&L and fees from Binance's fill confirmations.

An active strategy keeps running on the Node.js service after you close the browser. After a restart, the service verifies the configured live account and resumes its existing strategy, including copied exits and local stop losses. **Pause New Entries** leaves stop losses and copied exits active for existing positions and continues reconciling submitted orders. To change portfolios or strategy settings, pause first and wait until all copied positions are closed and pending orders are reconciled.

The **P&L** ledger covers only automated copy trades, manual futures trades, and spot buys placed through the workbench. The SQLite file is `.trade-data/orders.sqlite`. The service reconciles actual fills by account, environment, market, symbol, and order identifier, then totals realized P&L and fees by asset. Spot buy amounts are recorded as cost, and unrealized P&L is shown separately. Existing copy trading history remains available. The order identifiers used to prevent duplicate manual orders in earlier versions contain too little information to reconstruct those fills and costs. Other exchange fills and account positions are fetched from Binance on demand and shown separately. If a current position cannot be matched to workbench fills, its unrealized P&L is marked as pending verification. Check funding fees separately in your Binance transaction history.

## Configuring the local Binance account

Set the live Binance HMAC key pair in the project root's `.env` file and restart the service.

```dotenv
BINANCE_API_KEY=
BINANCE_API_SECRET=
```

Open the workbench directly on `127.0.0.1` or `localhost`. The service keeps the key and secret on the server and verifies the account automatically. It reads the UID from the signed Spot account endpoint, including for futures-only users, and verifies futures access separately. Check the UID and verified markets in the sidebar. Order placement requires trading permissions for that market. Public data is available with the variables left blank.

To rotate a key, update `.env` and restart the service. A replacement key for the same Binance UID retains access to the same strategies, orders, and P&L. If you upgraded from a version with key-based workspaces, use the original, still-valid live key first so the service can verify ownership of those records. Existing testnet rows retain their original SQLite scope.

SQLite persists account UIDs, strategies, orders, and P&L records. Upgrading clears encrypted credentials stored by earlier versions from the current database. Database backups and decrypted files created before upgrading retain their original contents.

## Market data and order placement

| Feature | Binance API and behavior |
| --- | --- |
| Futures market data | `/fapi/v2/ticker/price` returns the latest trade price, and `/fapi/v1/premiumIndex` returns the mark price. The page uses WebSocket updates and fetches HTTP snapshots on first load or when the stream is interrupted. |
| Futures positions and balances | The private user stream notifies the workbench of account, fill, and funding changes. Signed `v2/account.position` and `v2/account.status` WebSocket requests refresh the snapshot, with HTTP fallback. The public mark-price stream updates unrealized P&L. |
| Futures realized P&L and funding | `/fapi/v1/userTrades` reconstructs reductions in the current position. `/fapi/v1/income` totals settled funding by asset. Hedge-mode totals apply to the contract from the verified opening time. If the opening is unknown, the table shows the last seven days for the contract. |
| Futures leverage and orders | `GET /fapi/v1/leverageBracket` returns the account's notional brackets and maximum leverage for the contract. The current position determines the applicable bracket. `/fapi/v1/symbolConfig` returns the configured leverage. The service sets leverage with `POST /fapi/v1/leverage`, then submits the order with `POST /fapi/v1/order`. |
| Market Quotes | One Binance WebSocket subscribes to the watched contracts' `@aggTrade` streams. The watchlist displays the latest trade price and time once per second. SQLite saves the watchlist. |
| Paper Futures | Binance WebSockets supply best bid and ask, mark price, and closed candles. HTTP supplies historical candles and fills in missing data. |
| Spot account and trade records | Signed WebSocket queries read balances, order status, and trade history when available. |

Paper Futures sizes each entry from the configured margin multiplied by leverage. Trading fees use the simulated fill notional, and P&L uses the filled quantity. Earlier rounds display 1× and retain their original amounts. The local workbench lists prior rounds in SQLite across browser workspaces. Each holding and completed trade records or reconstructs the closed candle, channel level, and time that triggered its entry.

For a manual futures entry, the workbench reads the current position mode from Binance. **Market** uses a fixed USDT margin. The available-balance slider fills in that amount. **Limit** accepts a limit price and a size in fixed USDT margin, a percentage of total futures equity, or contract quantity. Limit orders stay open until filled or canceled (GTC). Click **Preview Long Entry** or **Preview Short Entry** to check the account, price, and quantity before confirming. In One-Way Mode, a fill on the opposite side first reduces the existing net position. Any excess opens a position on the opposite side.

To close a position manually, go to **Futures Account → Current Positions** and click **Close** on the relevant row. Choose the full position, a percentage, or a contract quantity. The workbench checks that the position still matches before sending the market order. In Hedge Mode, you can manage long and short positions independently. **View Fills** on a position row opens recent fills for that contract and their sources where available.

Open **Futures Orders → P&L Calculator** to estimate futures P&L and return using the direction, entry price, target exit price, margin, and leverage. The estimate assumes a full exit at the target and excludes trading fees, funding, and liquidation. **Futures Account** displays Binance's mark-price-based unrealized P&L for actual positions.

Each confirmation uses a unique client order ID, which the service records in SQLite before forwarding the order. For position closes, the workbench automatically checks the original order when the result is pending and refreshes the positions when confirmed. For futures entries, select **Look Up Original Order** if the request times out. The Binance response shows the status, filled quantity, and average fill price.

## Build, deployment, and maintenance

```sh
npm test
npm run build
npm start
```

`src/components/` contains the interfaces for lookups, positions, market data, and order placement. `server/portfolio-monitor.js` collects public fills, and `src/usePortfolioHistory.ts` reads monitor status and paginates archived fills. `src/futures.ts` is the browser-side trading API client. `worker/futures.js` and `worker/spot.js` handle their respective markets, and `worker/trading.js` handles identity, request signing, and duplicate order prevention.

Run `npm start` from the project root to serve the app at `http://127.0.0.1:3000` by default. Use `HOST` and `PORT` to change the bind address and port. The environment-configured account requires direct, same-origin access from the local machine. The launchers load `.env` and `.env.local`, with process variables taking precedence over file values. Store `.trade-data/` on persistent storage so strategies, order reconciliation records, and the P&L ledger survive restarts. Both servers share `server/api.js`.

Binance references are available for [USDⓈ-M Futures](https://developers.binance.com/docs/derivatives/usds-margined-futures/general-info), [Spot trading endpoints](https://developers.binance.com/docs/binance-spot-api-docs/rest-api/trading-endpoints), and [copy trading portfolio metrics](https://www.binance.com/en/support/faq/detail/54aa6d3b43bc4f6eb4a3a6e3aea40acd).
