<script setup lang="ts">
import { computed } from 'vue'
import { Close, Lightning } from '@element-plus/icons-vue'
import { channelNames, newsTime, type LiveNews } from '../live-news'
import WorkspaceDialog from './WorkspaceDialog.vue'

const props = defineProps<{ live: LiveNews }>()
const emit = defineEmits<{ all: [] }>()
const alert = computed(() => props.live.feed.notification)
const selected = computed(() => props.live.feed.selected)
function openAll() {
  props.live.dismiss()
  emit('all')
}
</script>

<template>
  <aside v-if="alert" class="news-alert" aria-label="交易所快讯">
    <div class="alert-meta">
      <Lightning aria-hidden="true" />
      <strong>{{ channelNames[alert.channel] }} · {{ alert.category }}</strong>
      <time>{{ newsTime(alert.receivedAt).slice(6) }}</time>
      <button class="icon-button" type="button" aria-label="关闭快讯" @click="live.dismiss"><Close /></button>
    </div>
    <button type="button" class="headline" @click="live.show(alert)">
      <strong role="status">{{ alert.title }}</strong>
      <span v-if="alert.body">{{ alert.body }}</span>
    </button>
    <div class="actions">
      <button type="button" class="text-button" @click="live.show(alert)">查看详情</button>
      <button type="button" class="text-button" @click="openAll">全部快讯<span v-if="live.feed.unread > 1">（{{ live.feed.unread }} 条新消息）</span></button>
    </div>
  </aside>
  <WorkspaceDialog v-if="selected" class="news-detail" :title="channelNames[selected.channel] + ' · ' + selected.category"
    movable @close="live.feed.selected = undefined">
    <article>
      <h3>{{ selected.title }}</h3>
      <div class="times">
        <span v-if="selected.publishedAt">{{ selected.channel === 'announcements' ? '发布' : '事件' }} {{ newsTime(selected.publishedAt) }}</span>
        <span>收到 {{ newsTime(selected.receivedAt) }}</span>
        <span v-if="selected.publishedAt && selected.receivedAt >= selected.publishedAt">相差 {{ selected.receivedAt - selected.publishedAt }} 毫秒</span>
        <span>北京时间</span>
      </div>
      <p v-if="selected.body">{{ selected.body }}</p>
      <p v-else class="muted">本条推送仅包含标题。</p>
    </article>
  </WorkspaceDialog>
</template>

<style scoped>
.news-alert {
  position: fixed; top: 16px; right: 18px; z-index: 100; width: min(440px, calc(100% - 36px));
  border: 1px solid #c0d6cb; border-top: 3px solid var(--green); border-radius: 12px;
  background: white; color: var(--ink); padding: 10px 16px 12px; box-shadow: 0 8px 36px #123b3030;
}
.alert-meta, .actions, .times { display: flex; align-items: center; gap: 8px; }
.alert-meta { font-size: 13px; color: var(--green); }
.alert-meta time, .times { color: var(--muted); font-variant-numeric: tabular-nums; font-size: 12px; }
.alert-meta time { margin-left: auto; }
.headline { display: grid; gap: 5px; text-align: left; width: 100%; border: none; padding: 7px 0 10px; background: none; line-height: 1.5; }
.headline strong, .headline span { display: -webkit-box; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.headline strong { -webkit-line-clamp: 3; font-size: 15px; }
.headline span { -webkit-line-clamp: 2; font-size: 13px; color: var(--muted); }
.headline:hover strong { color: var(--green); }
.actions { justify-content: space-between; }
.news-detail { width: min(740px, calc(100% - 28px)); }
article { overflow-wrap: anywhere; line-height: 1.75; }
h3 { margin: 0 0 8px; font-size: 19px; line-height: 1.5; }
.times { flex-wrap: wrap; gap: 2px 14px; padding-bottom: 12px; border-bottom: 1px solid var(--line); }
article p { font-size: 15px; white-space: pre-wrap; margin: 14px 0 0; }
@media (max-width: 540px) {
  .news-alert { top: 8px; right: 8px; width: calc(100% - 16px); padding: 9px 12px; }
  .alert-meta { flex-wrap: wrap; }
}
</style>
