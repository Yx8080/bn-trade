<script setup lang="ts">
import { ref, watch, watchEffect } from 'vue'

const props = defineProps<{
  label: string
  hasMore?: boolean
  loading?: boolean
  paused?: boolean
  error?: string
  resetKey?: string | number
}>()
const emit = defineEmits<{ more: [scrolled: boolean] }>()
const viewport = ref<HTMLElement>()
const tail = ref<HTMLElement>()

watch(() => props.resetKey, () => {
  if (viewport.value) viewport.value.scrollTop = 0
}, { flush: 'post' })

watchEffect(onCleanup => {
  const root = viewport.value
  const target = tail.value
  if (!root || !target || !props.hasMore || props.loading || props.paused || props.error) return
  let watching = true
  const observer = new IntersectionObserver(([entry]) => {
    if (watching && entry?.isIntersecting) emit('more', root.scrollTop > 0)
  }, { root, rootMargin: '0px 0px 48px 0px' })
  observer.observe(target)
  onCleanup(() => { watching = false; observer.disconnect() })
}, { flush: 'post' })
</script>

<template>
  <div ref="viewport" class="table-scroll scrolling-table" tabindex="0" role="region" :aria-label="label">
    <div class="scrolling-table-content">
      <slot />
      <p v-if="loading" class="table-load-status" role="status">正在读取更多记录…</p>
      <p v-else-if="error" class="table-load-status" role="alert">
        {{ error }} <button class="text-button" type="button" :disabled="paused" @click="emit('more', true)">重试</button>
      </p>
      <div v-if="hasMore" ref="tail" class="table-scroll-tail" aria-hidden="true"></div>
    </div>
  </div>
</template>

<style scoped>
.scrolling-table { max-height: min(64vh, 34rem); }
.scrolling-table-content { width: max-content; min-width: 100%; }
.scrolling-table:focus-visible { outline: 2px solid #71af9a; outline-offset: -2px; }
.scrolling-table :deep(thead) { position: sticky; top: 0; z-index: 1; }
.table-load-status { position: sticky; left: 0; width: fit-content; max-width: 90vw; padding: 10px 22px; color: var(--muted); font-size: 12px; }
.table-load-status[role='alert'] { color: #943f2d; }
.table-scroll-tail { height: 1px; }
</style>
