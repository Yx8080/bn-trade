<script setup lang="ts">
import { onUnmounted, ref } from 'vue'
import { Setting } from '@element-plus/icons-vue'
import { leadSourceNames } from '../portfolios'
import { formatTradeTime, fundingAnomalyChange, fundingAnomalyLabel, saveFundingAnomalyRules,
  type FundingAnomalyFeed, type FundingAnomalyRules } from '../trades'
import WorkspaceDialog from './WorkspaceDialog.vue'

const props = defineProps<{ feed?: FundingAnomalyFeed; offline: boolean }>()
const draft = ref<FundingAnomalyRules>()
const error = ref('')
const saving = ref(false)
let request: AbortController | undefined

function edit() {
  if (!props.feed) return
  error.value = ''
  draft.value = { ...props.feed.rules }
}

function dismiss() {
  if (!saving.value) draft.value = undefined
}

async function save() {
  if (!draft.value || saving.value) return
  saving.value = true
  error.value = ''
  const current = new AbortController()
  request = current
  try {
    await saveFundingAnomalyRules(draft.value, current.signal)
    if (!current.signal.aborted) draft.value = undefined
  } catch (cause) {
    if (!current.signal.aborted) error.value = cause instanceof Error ? cause.message : '保存异动规则失败。'
  } finally {
    saving.value = false
    request = undefined
  }
}

onUnmounted(() => request?.abort())
</script>

<template>
  <section class="panel ledger-card" aria-label="资金费率异动记录">
    <div class="ledger-heading anomaly-heading">
      <div>
        <h2>资金费率异动</h2>
        <p v-if="feed" class="ticket-hint">
          {{ feed.rules.scope === 'hourly' ? '每小时结算合约' : '所有已确认的结算周期' }} · 三个平台最近 50 条中筛选
        </p>
      </div>
      <button class="btn small" type="button" :disabled="!feed" aria-haspopup="dialog" @click="edit">
        <Setting aria-hidden="true" /> 异动规则
      </button>
    </div>
    <p v-if="offline" class="notice warning" role="status">异动提醒连接中断，正在重新连接。</p>
    <div v-if="feed?.events.length" class="table-scroll" tabindex="0" role="region" aria-label="异动记录列表">
      <table>
        <thead>
          <tr>
            <th scope="col">平台</th>
            <th scope="col">合约</th>
            <th scope="col">触发原因</th>
            <th scope="col">变化</th>
            <th scope="col">下次结算（UTC+8）</th>
            <th scope="col">提醒时间（UTC+8）</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="event in feed.events" :key="event.id">
            <td>{{ leadSourceNames[event.platform] }}</td>
            <td><strong>{{ event.symbol }}</strong></td>
            <td>{{ fundingAnomalyLabel(event) }} <small>{{ event.intervalHours }} 小时结算</small></td>
            <td>{{ fundingAnomalyChange(event) }}</td>
            <td class="time-cell">{{ formatTradeTime(event.nextFundingTime) }}</td>
            <td class="time-cell">{{ formatTradeTime(event.detectedAt) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else class="empty-state">
      <strong>{{ feed ? '暂无达到规则的异动' : '正在连接异动提醒' }}</strong>
      <p v-if="feed">每轮结算先积累 5 分钟基线，至少间隔 15 秒的新报价确认达标后提醒。</p>
    </div>
  </section>

  <WorkspaceDialog v-if="draft" title="资金费率异动规则" @close="dismiss">
    <form class="anomaly-form" @submit.prevent="save">
      <label class="field">
        <span>费率跳变监控范围</span>
        <select v-model="draft.scope" :disabled="saving">
          <option value="hourly">每小时结算</option>
          <option value="all">所有已确认的结算周期</option>
        </select>
      </label>
      <label class="field">
        <span>放大后的最低绝对费率（%）</span>
        <input v-model.number="draft.minimumPercent" :disabled="saving" type="number" min="0.000001" max="100" step="any" required />
      </label>
      <label class="field">
        <span>绝对费率最低增幅（百分点）</span>
        <input v-model.number="draft.increasePoints" :disabled="saving" type="number" min="0.000001" max="100" step="any" required />
      </label>
      <label class="field">
        <span>翻转前后最低绝对费率（%）</span>
        <input v-model.number="draft.flipPercent" :disabled="saving" type="number" min="0.000001" max="100" step="any" required />
      </label>
      <p class="ticket-hint">三家平台共用阈值，各自计算基线。币安由 4 或 8 小时、欧易由 2、4 或 8 小时切换为每小时结算时，单独提醒。</p>
      <p v-if="error" class="notice error" role="alert">{{ error }}</p>
      <div class="dialog-actions">
        <button class="btn" type="button" :disabled="saving" @click="dismiss">取消</button>
        <button class="btn primary" type="submit" :disabled="saving">{{ saving ? '保存中…' : '保存规则' }}</button>
      </div>
    </form>
  </WorkspaceDialog>
</template>

<style scoped>
.anomaly-heading { display: flex; align-items: center; }
.anomaly-heading .ticket-hint { margin-top: 3px; }
.anomaly-form { display: grid; gap: 12px; }
.anomaly-form .dialog-actions { margin-top: 4px; }
.table-scroll:focus-visible { outline: 2px solid #71af9a; outline-offset: -2px; }
</style>
