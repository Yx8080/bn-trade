<script setup lang="ts">
import { computed, ref } from 'vue'
import { ArrowRight, Search, TopRight } from '@element-plus/icons-vue'
import { amount, color, pct, priceChange, quote, trendLine } from '../alpha'
import { formatTradeTime } from '../trades'
import type { DexBoard } from '../alpha-dex'
import AlphaDailyMoves from './AlphaDailyMoves.vue'
import WorkspaceDialog from './WorkspaceDialog.vue'

const props = defineProps<{ board: DexBoard; retryAt?: number | null; offline: boolean }>()
const minimum = defineModel<number>('minimum', { required: true })
const range = defineModel<number>('range', { required: true })
const threshold = defineModel<number>('threshold', { required: true })
const mode = ref<'watch' | 'rising' | 'holdings' | 'dex'>('watch')
const swaps = computed(() => mode.value === 'dex')
const onlyHits = ref(false)
const onlyRepeated = ref(false)
const search = ref('')
const selected = ref('')
const detail = computed(() => props.board.entries.find(entry => entry.row.alphaId === selected.value))
const rows = computed(() => {
  const term = search.value.trim().toUpperCase()
  const entries = mode.value === 'dex' ? (onlyHits.value ? props.board.matches : props.board.entries)
    : mode.value === 'watch' && onlyRepeated.value ? props.board.repeated : props.board[mode.value]
  return term ? entries.filter(({ row, pool }) => [row.symbol, row.name, row.chain, row.address, pool?.dex]
    .some(s => s?.toUpperCase().includes(term))) : entries
})
const explorers: Record<string, string> = {
  bsc: 'bscscan.com', eth: 'etherscan.io', base: 'basescan.org', robinhood: 'robin.etherscan.io',
  solana: 'solscan.io', 'sui-network': 'suiscan.xyz/mainnet', arbitrum: 'arbiscan.io',
  polygon_pos: 'polygonscan.com', avax: 'snowtrace.io', optimism: 'optimistic.etherscan.io',
}
function link(network: string, id: string, tx = false) {
  const type = tx ? 'tx' : ['solana', 'sui-network'].includes(network) ? 'account' : 'address'
  return 'https://' + explorers[network] + '/' + type + '/' + encodeURIComponent(id)
}
const short = (id: string) => id.slice(0, 6) + '…' + id.slice(-5)
const time = (at: number) => formatTradeTime(at).slice(11, 19)
const venue = (id: string) => id.split('-')[0]
const usd = (n: number) => '$' + n.toLocaleString('zh-CN', { maximumFractionDigits: 2 })
const points = (n?: number | null) => n == null ? '—' : (n > 0 ? '+' : '') + n.toFixed(3)
const latest = computed(() => Math.max(0, ...props.board.holdings.map(e => e.h?.at ?? 0)))
const dailyHint = 'Alpha 主交易对最近 7 个完整自然日的单日最大涨幅和最大跌幅，按北京时间每天开盘到收盘计算'
</script>

<template>
  <section class="panel ledger-card dex" aria-label="链上吸筹">
    <div class="ledger-heading">
      <div v-if="!swaps">
        <h2>前十地址持仓集中，币价横盘</h2>
        <p class="sub">链上币价 4h 涨幅 ≤ 5% · 24h 涨幅 ≤ 8% · 持仓占比约每 5 分钟采样</p>
      </div>
      <div v-else>
        <h2>同一地址分批净买入</h2>
        <p class="sub">近 1h 至少买 2 笔，首末相隔 ≥ 1 分钟 · 较均价涨幅 ≤ {{ range }}% · 6h ≤ 5% · 24h ≤ 8%</p>
      </div>
      <div class="dex-filters">
        <label v-if="!swaps" class="field">前十持仓占比
          <select v-model="threshold">
            <option v-for="n in [80, 90, 95, 99]" :key="n" :value="n">≥ {{ n }}%</option>
          </select>
        </label>
        <label v-else class="field">净买入至少
          <select v-model="minimum">
            <option v-for="n in [1, 2, 5, 10]" :key="n" :value="n * 10000">{{ n }} 万美元</option>
          </select>
        </label>
        <label class="field">1h 涨跌范围
          <select v-model="range">
            <option v-for="n in [1, 2, 3]" :key="n" :value="n">±{{ n }}%</option>
          </select>
        </label>
      </div>
    </div>
    <div v-if="!swaps" class="progress">
      <span>持仓可用 <b>{{ board.measured }} / {{ board.entries.length }}</b></span>
      <span>横盘且前十 ≥ 99% <b>{{ board.extreme }}</b></span>
      <span v-if="latest">最近采样 <b>{{ time(latest) }}</b></span>
      <details>
        <summary>如何判断持续上升？</summary>
        <p>按链和代币合约读取币安 Web3 的前十持仓占比与链上币价，覆盖直接在链上交易的代币。占比变化按百分点算，例如 80% 到 81% 记为 +1。历史从本地首次采集开始，缺少同期样本时显示「—」。</p>
        <p>近一小时内至少 3 个连续样本、跨度不少于 9 分钟，至少两次上升各达到 0.01 个百分点，且净增至少 0.05 个百分点，才标记「持续上升」。两次采样间隔超过 12 分钟就重新累计。</p>
        <p>「仅看分批净买」在集中横盘中筛选完整一小时样本里有同一发起地址至少分两笔买入、首末相隔至少 1 分钟、扣掉卖出后金额和数量都净增加的币种。按单地址净买入额排序，不限单笔或累计金额。「DEX 分批」另设大额门槛，覆盖全部扫描币种。</p>
        <p>前十中可能有交易所、锁仓合约和流动性池。排名变化、转账和供应量变化也会影响占比。DEX 成交单独按交易发起地址统计，无法确认交易来自前十地址。</p>
      </details>
    </div>
    <div v-else class="progress">
      <span>已核对交易 <b>{{ board.checked }}</b></span>
      <span>样本不足 <b>{{ board.partial }}</b></span>
      <span>排队中 <b>{{ board.pending + board.queued }}</b></span>
      <span>行情初筛排除 <b>{{ board.excluded }}</b></span>
      <span v-if="board.unavailable">数据不可用 <b>{{ board.unavailable }}</b></span>
      <details>
        <summary>如何判断吸筹？</summary>
        <p>用 Alpha 永续名单里的链和合约地址查找 GeckoTerminal 主交易池。先排除一小时成交额不足 1 万美元、涨跌超过 ±3% 或 6h、24h 涨幅超限的池，再逐池核对 Swap。金额和涨跌筛选会即时作用于已采集的样本。</p>
        <p>同一发起地址至少两笔独立买入，首末相隔至少 1 分钟，逐笔累计金额与代币数量并扣除卖出。同一交易内多次兑换只计一笔，普通转账不计入。取分批净买入最高的地址，等最近买入后的报价再判断涨幅。</p>
        <p>主池价格约每 6 分钟更新。成交取每次采样前一小时，单次最多 300 笔，连续采样补齐后才计入命中。行情超过 10 分钟或成交样本超过 20 分钟暂停判断。刷新页面不会跳过请求队列。</p>
        <p>仅覆盖该链主池。BSC、Base、以太坊、Robinhood 上，完整样本中排名第一且净买入至少 1 万美元时，额外查询最近一笔买入的链上回执。仅在该笔代币转账有唯一净接收地址时显示。交易可能由路由或套利程序发起，不能据此确认最终持仓或买入意图。</p>
      </details>
    </div>
    <p v-if="offline" class="notice warning" role="status">监控连接已中断，暂停判断，等待最新快照。</p>
    <p v-else-if="retryAt" class="notice warning" role="status">DEX 成交接口限频，预计 {{ time(retryAt) }} 重试。前十持仓独立更新。</p>
    <div class="tools">
      <nav class="trade-tabs" aria-label="链上筛选">
        <button type="button" :aria-pressed="mode === 'watch'" @click="mode = 'watch'">集中横盘 {{ board.watch.length }}</button>
        <button type="button" :aria-pressed="mode === 'rising'" @click="mode = 'rising'">持续上升 {{ board.rising.length }}</button>
        <button type="button" :aria-pressed="mode === 'holdings'" @click="mode = 'holdings'">全部币种 {{ board.entries.length }}</button>
        <button type="button" :aria-pressed="swaps" @click="mode = 'dex'">DEX 分批 {{ board.matches.length }}</button>
      </nav>
      <label v-if="swaps" class="sub"><input v-model="onlyHits" type="checkbox" /> 仅看达标</label>
      <label v-else-if="mode === 'watch'" class="sub" title="同一发起地址近一小时分批买入，扣掉卖出后仍为净买入，不限金额">
        <input v-model="onlyRepeated" type="checkbox" /> 仅看分批净买 {{ board.repeated.length }}
      </label>
      <label class="field search">
        <Search aria-hidden="true" />
        <input v-model="search" type="search" placeholder="搜索币种、链、DEX 或合约地址" aria-label="搜索币种、链、DEX 或合约地址" />
      </label>
    </div>
    <div v-if="rows.length && !swaps" class="table-scroll" tabindex="0" role="region" aria-label="前十地址持仓占比">
      <table>
        <thead><tr>
          <th>币种 / 链</th><th class="numeric">前十占比</th><th>近 1h 走势</th>
          <th class="numeric">1h 变化</th><th class="numeric">4h 变化</th><th class="numeric">24h 变化</th>
          <th class="numeric">链上价格</th><th class="numeric">1h 涨跌</th>
          <th class="numeric" :title="dailyHint">7 日内单日最大涨跌</th><th>DEX 分批净买入</th>
          <th aria-label="详情"></th>
        </tr></thead>
        <tbody>
          <tr v-for="{row, h, holderLabel, watch, state, hit, label, buyer} in rows" :key="row.alphaId"
            :class="{ hit: watch && (h?.rising || hit) }" @click="selected = row.alphaId">
            <td><button type="button" :aria-label="'查看 ' + row.symbol + ' 持仓与成交'" @click.stop="selected = row.alphaId">{{ row.symbol }}</button>
              <small>{{ row.chain }}</small>
            </td>
            <td class="numeric">
              <b v-if="h" :class="{ extreme: h.share >= 99 }">{{ h.share.toFixed(3) }}%</b>
              <template v-else>—</template>
              <small :class="{ emphasis: h?.rising && watch }">{{ holderLabel }}</small>
            </td>
            <td>
              <template v-if="h && h.series.length > 1">
                <svg class="spark" :class="color(h.increase)" viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true">
                  <polyline :points="trendLine(h.series)" fill="none" stroke="currentColor" stroke-width="1.5" vector-effect="non-scaling-stroke" />
                </svg>
                <small>{{ Math.floor((h.at - h.since) / 60000) }} 分钟 · {{ points(h.increase) }}</small>
              </template>
              <small v-else>{{ h ? '首个样本' : '—' }}</small>
            </td>
            <td v-for="(value, key) in [h?.delta1h, h?.delta4h, h?.delta24h]" :key="key" class="numeric" :class="color(value)">{{ points(value) }}</td>
            <td class="numeric">{{ quote(h?.price) }}<small v-if="h">{{ time(h.at) }}</small></td>
            <td :class="color(h?.change1h)" class="numeric">{{ pct(h?.change1h) }}</td>
            <td class="numeric"><AlphaDailyMoves :row="row" /></td>
            <td>
              <template v-if="state === 'ready' && buyer">
                <b :class="{ emphasis: hit }">{{ usd(buyer.net) }}</b><small>{{ buyer.buys }} 买 / {{ buyer.sells }} 卖</small>
              </template>
              <span v-else class="result">{{ label }}</span>
            </td>
            <td class="arrow"><ArrowRight aria-hidden="true" /></td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else-if="rows.length" class="table-scroll" tabindex="0" role="region" aria-label="主池成交与净买入排名">
      <table>
        <thead><tr>
          <th>币种 / 链</th><th>观察结果</th>
          <th class="numeric" title="分批净买入最高的单个发起地址，美元">分批净买入额</th>
          <th class="numeric">买入 / 卖出笔数</th>
          <th class="numeric">主池现价</th><th class="numeric">1h 涨跌</th>
          <th class="numeric">6h / 24h 涨跌</th><th class="numeric" :title="dailyHint">7 日内单日最大涨跌</th>
          <th class="numeric">1h 成交额</th>
          <th>成交采样</th><th aria-label="详情"></th>
        </tr></thead>
        <tbody>
          <tr v-for="{row, pool, sample, buyer, state, hit, label} in rows" :key="row.alphaId"
            :class="{ hit, incomplete: state === 'partial' }" @click="selected = row.alphaId">
            <td><button type="button" :aria-label="'查看 ' + row.symbol + ' 链上成交'" @click.stop="selected = row.alphaId">{{ row.symbol }}</button>
              <small>{{ row.chain }}<template v-if="pool"> · {{ venue(pool.dex) }}</template></small>
            </td>
            <td><span class="result">{{ label }}</span>
              <small v-if="hit && buyer?.recipient">{{ buyer.address === buyer.recipient ? '最近一笔同一地址收币' : '最近一笔其他地址收币' }}</small>
            </td>
            <td class="numeric">
              <template v-if="buyer && ['ready', 'partial'].includes(state)">
                <b :title="usd(buyer.net)">{{ usd(buyer.net) }}</b>
                <small :title="buyer.address">{{ short(buyer.address) }}</small>
              </template>
              <template v-else>—</template>
            </td>
            <td class="numeric">{{ buyer && ['ready', 'partial'].includes(state) ? buyer.buys + ' / ' + buyer.sells : '—' }}</td>
            <td class="numeric" :title="pool && '行情采样 ' + time(pool.at)">{{ quote(pool?.price) }}</td>
            <td class="numeric" :class="color(pool?.change1h)">{{ pct(pool?.change1h) }}</td>
            <td class="numeric"><span :class="color(pool?.change6h)">{{ pct(pool?.change6h) }}</span>
              <small :class="color(pool?.change24h)">{{ pct(pool?.change24h) }}</small>
            </td>
            <td class="numeric"><AlphaDailyMoves :row="row" /></td>
            <td class="numeric" :title="pool?.volume != null ? usd(pool.volume) : ''">{{ pool?.volume != null ? '$' + amount(pool.volume) : '—' }}</td>
            <td>{{ sample ? time(sample.at) : '—' }}
              <small v-if="sample && state === 'partial'">覆盖 {{ Math.floor((sample.at - sample.since) / 60_000) }} 分钟</small>
            </td>
            <td class="arrow"><ArrowRight aria-hidden="true" /></td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else class="empty-state" role="status">
      <strong v-if="search">没有匹配的币种</strong>
      <strong v-else-if="swaps">{{ board.checked ? '已核对的样本暂未命中' : '暂时没有可核对的完整一小时样本' }}</strong>
      <strong v-else-if="mode === 'rising'">暂未观察到集中横盘币种的前十占比持续上升，至少需要 3 次采样。</strong>
      <strong v-else-if="mode === 'watch' && onlyRepeated">集中横盘币种的完整样本中，暂未发现同一地址分批净买入。</strong>
      <strong v-else>{{ board.measured ? '暂未发现同时满足持仓和价格条件的币种' : '前十地址持仓数据暂不可用，等待采样。' }}</strong>
      <button type="button" class="text-button" @click="search = ''; onlyHits = onlyRepeated = false; if (!swaps) mode = 'holdings'">查看全部扫描</button>
    </div>
    <p class="caption">
      {{ dailyHint }}。<br />
      <template v-if="!swaps">占比变化单位为百分点。「—」表示缺少同期样本。前十持仓和币价来自币安 Web3，DEX 成交来自 GeckoTerminal，无法确认交易发起地址属于前十。</template>
      <template v-else>来源 <a href="https://www.geckoterminal.com/" target="_blank" rel="noreferrer">GeckoTerminal</a> · 仅统计主池兑换，按交易发起地址汇总。样本不足时金额仅供核对。点击币种查看地址与交易哈希。</template>
    </p>
  </section>
  <WorkspaceDialog v-if="detail" class="evidence" :title="detail.row.symbol + ' · 持仓与链上成交'" @close="selected = ''">
    <div v-if="detail.h" class="concentration">
      <b>前十持仓 {{ detail.h.share.toFixed(3) }}% · {{ detail.holderLabel }}</b>
      <p>{{ time(detail.h.since) }} – {{ time(detail.h.at) }} · {{ detail.h.series.length }} 次采样，{{ detail.h.rises }} 次上升 ≥ 0.01 个百分点</p>
      <p v-if="detail.h.series.length > 1">期间净变化 {{ points(detail.h.increase) }} 个百分点</p>
      <p>链上价格 {{ quote(detail.h.price) }} 美元 · 1h {{ pct(detail.h.change1h) }} · 4h {{ pct(detail.h.change4h) }} · 24h {{ pct(detail.h.change24h) }}</p>
      <p class="sub">前十可能包含交易所、锁仓或流动性池地址。以下 DEX 成交独立统计。</p>
    </div>
    <AlphaDailyMoves :row="detail.row" expanded />
    <div class="evidence-head">
      <b>{{ detail.row.chain }} · {{ detail.label }}</b>
      <a v-if="detail.pool" :href="'https://www.geckoterminal.com/' + detail.pool.network + '/pools/' + encodeURIComponent(detail.pool.pool)"
        target="_blank" rel="noreferrer">{{ detail.pool.dex }} 主池 <TopRight aria-hidden="true" /></a>
    </div>
    <p class="address">{{ detail.row.address }}</p>
    <p v-if="detail.pool" class="summary">
      {{ time(detail.pool.at) }} 主池价 {{ quote(detail.pool.price) }} 美元 · 1h {{ pct(detail.pool.change1h) }}
      · 6h {{ pct(detail.pool.change6h) }} · 24h {{ pct(detail.pool.change24h) }}
    </p>
    <template v-if="detail.sample && detail.pool">
      <p class="summary">{{ time(detail.sample.since) }} – {{ time(detail.sample.at) }} 北京时间 · 共 {{ detail.sample.count }} 笔兑换 · 分批净买入前 5 个发起地址</p>
      <p v-if="detail.state !== 'ready'" class="notice warning">本次样本未纳入判断。{{ detail.label }}，以下仅展示最近一次采样。</p>
      <div v-for="wallet in detail.sample.buyers" :key="wallet.address" class="wallet">
        <div class="evidence-head">
          <a :href="link(detail.pool.network, wallet.address)" target="_blank" rel="noreferrer" :title="wallet.address">
            {{ short(wallet.address) }} <TopRight aria-hidden="true" />
          </a>
          <strong>净买入 {{ usd(wallet.net) }}</strong>
        </div>
        <p>{{ time(wallet.firstBuyAt) }} – {{ time(wallet.lastBuyAt) }} 分批买入 {{ usd(wallet.buy) }}（{{ wallet.buys }} 笔） · 卖出 {{ usd(wallet.sell) }}（{{ wallet.sells }} 笔）</p>
        <p>净买入 {{ quote(wallet.qty) }} {{ detail.row.symbol }} · 买入均价 {{ quote(wallet.average) }} 美元</p>
        <p v-if="detail.pool.at >= wallet.lastBuyAt">主池价较买入均价 {{ pct(priceChange(detail.pool.price, wallet.average)) }}</p>
        <a :href="link(detail.pool.network, wallet.hash, true)" target="_blank" rel="noreferrer" :title="wallet.hash">
          最近买入 {{ time(wallet.lastBuyAt) }} · {{ short(wallet.hash) }} <TopRight aria-hidden="true" />
        </a>
        <p v-if="wallet.recipient">
          该笔代币净接收地址
          <a :href="link(detail.pool.network, wallet.recipient)" target="_blank" rel="noreferrer" :title="wallet.recipient">
            {{ short(wallet.recipient) }} <TopRight aria-hidden="true" />
          </a>
          {{ wallet.recipient === wallet.address ? '与发起地址相同' : '与发起地址不同' }}
        </p>
        <p v-else-if="wallet === detail.buyer && wallet.net >= 10000" class="summary">该笔接收地址尚未核实。</p>
      </div>
      <p v-if="!detail.sample.buyers.length" class="summary">样本中没有相隔至少一分钟、分批买入且金额与数量均净增加的地址。</p>
    </template>
    <p v-else class="summary">尚无逐笔交易样本。主池一小时成交额至少 1 万美元，且价格通过初筛才会进入采样队列。</p>
    <p class="caption">金额按交易发起地址归集，实际收币方可能不同。主池净买入不等于钱包余额增加，其他池、跨链和转账未计入。</p>
  </WorkspaceDialog>
</template>

<style scoped>
.ledger-heading, .progress, .tools, .dex-filters, .evidence-head { display: flex; align-items: center; flex-wrap: wrap; gap: 10px 16px; }
.ledger-heading { padding: 17px 20px 13px; }
.sub, .progress, .caption, .summary, .address { color: var(--muted); font-size: 12px; line-height: 1.7; }
.sub { margin-top: 4px; }
.dex-filters .field { flex-direction: row; align-items: center; white-space: nowrap; }
.dex-filters select { width: auto; height: 33px; }
.progress { margin: 0 20px; padding: 10px 0; border-block: 1px solid var(--line); gap: 5px 16px; }
.progress b { color: var(--ink); font-variant-numeric: tabular-nums; }
.progress details { margin-left: auto; }
details[open] { width: 100%; }
details p { margin-top: 6px; }
summary, a { color: var(--green); cursor: pointer; }
.tools { justify-content: space-between; padding: 12px 20px; }
.trade-tabs { margin: 0; }
.trade-tabs button { font-size: 12px; padding: 6px 12px; }
.search { position: relative; width: 245px; }
.search input { padding-left: 31px; height: 34px; }
.search svg { position: absolute; top: 9px; left: 9px; width: 16px; height: 16px; color: var(--muted); }
.table-scroll { max-height: max(325px, calc(100dvh - 410px)); }
table { border-collapse: separate; border-spacing: 0; }
th, td { padding: 10px 8px; }
th { position: sticky; top: 0; z-index: 1; }
tr { --bg: white; }
tr.hit { --bg: #f1faf5; }
tbody tr:hover { --bg: #f4f7f5; }
td { background: var(--bg); cursor: pointer; }
td button { border: 0; background: transparent; font-weight: 680; padding: 0; font-size: 14px; }
td small { display: block; margin-top: 3px; font-size: 11px; }
.result { color: var(--muted); font-size: 12px; }
.hit .result, .incomplete .result { padding: 3px 7px; border-radius: 5px; background: #dff3e8; color: var(--green); font-weight: 600; }
.incomplete .result { background: #fff4df; color: #986416; }
.hit td:first-child { box-shadow: inset 3px 0 var(--green); }
.emphasis { color: var(--green); font-weight: 650; }
.extreme { color: #995800; background: #fff1d7; padding: 2px 5px; border-radius: 5px; }
.spark { display: block; width: 85px; height: 20px; }
.concentration { background: #f1f7f4; padding: 12px 14px; margin-bottom: 16px; border-radius: 8px; }
.concentration b { color: var(--green); }
.concentration p { margin-top: 4px; }
.arrow { width: 26px; color: var(--muted); }
.arrow svg, a svg { width: 13px; vertical-align: middle; }
.caption { padding: 10px 20px; }
.evidence { width: min(610px, calc(100% - 24px)); font-size: 13px; line-height: 1.7; }
.evidence-head { justify-content: space-between; }
.address { word-break: break-all; margin-bottom: 12px; }
.wallet, .evidence .caption { border-top: 1px solid var(--line); padding: 12px 0 0; margin-top: 12px; }
.wallet p { margin: 4px 0; }
@media (max-width: 1150px) {
  :is(td,th):first-child { position: sticky; left: 0; padding-left: 12px; z-index: 1; }
  th:first-child { z-index: 2; }
  .ledger-heading, .tools, .caption { padding-inline: 13px; }
  .progress { margin-inline: 13px; }
}
@media (max-width: 740px) {
  .search, .trade-tabs, .progress details { width: 100%; }
  .trade-tabs { display: grid; grid-template-columns: 1fr 1fr; }
  .dex-filters .field { flex-direction: column; align-items: flex-start; flex: 1; }
  .dex-filters, .dex-filters select { width: 100%; }
  td { font-size: 12px; }
  td small { max-width: 102px; overflow: hidden; text-overflow: ellipsis; }
}
</style>
