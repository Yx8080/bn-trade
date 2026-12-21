<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { Close, Rank } from '@element-plus/icons-vue'

const props = defineProps<{ title: string; movable?: boolean; drawer?: boolean }>()
const emit = defineEmits<{ close: [] }>()
const dialog = ref<HTMLDialogElement>()
const offset = ref({ x: 0, y: 0 })
const drag = shallowRef<{ pointerId: number; startX: number; startY: number; x: number; y: number }>()
let resizeObserver: ResizeObserver | undefined

function place(x: number, y: number) {
  const rect = dialog.value?.getBoundingClientRect()
  if (!rect) return
  const left = rect.left - offset.value.x
  const top = rect.top - offset.value.y
  const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max))
  const boundedX = clamp(x, -left, document.documentElement.clientWidth - rect.width - left)
  const boundedY = clamp(y, -top, window.innerHeight - rect.height - top)
  if (boundedX !== offset.value.x || boundedY !== offset.value.y) offset.value = { x: boundedX, y: boundedY }
}

function fitViewport() {
  place(offset.value.x, offset.value.y)
}

function startDrag(event: PointerEvent) {
  if (!props.movable || drag.value || !event.isPrimary || event.button !== 0 ||
    !(event.currentTarget instanceof HTMLElement) || (event.target instanceof Element && event.target.closest('button'))) return
  event.preventDefault()
  event.currentTarget.setPointerCapture(event.pointerId)
  drag.value = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, ...offset.value }
}

function moveDrag(event: PointerEvent) {
  const start = drag.value
  if (start?.pointerId !== event.pointerId) return
  place(start.x + event.clientX - start.startX, start.y + event.clientY - start.startY)
}

function stopDrag(event: PointerEvent) {
  if (drag.value?.pointerId === event.pointerId) drag.value = undefined
}

function closeFromBackdrop(event: MouseEvent) {
  if (!props.drawer || !dialog.value) return
  const { top, right, bottom, left } = dialog.value.getBoundingClientRect()
  if (event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom) emit('close')
}

onMounted(() => {
  const element = dialog.value
  element?.showModal()
  if (props.movable && element) {
    resizeObserver = new ResizeObserver(fitViewport)
    resizeObserver.observe(element)
    window.addEventListener('resize', fitViewport)
  }
})
onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  window.removeEventListener('resize', fitViewport)
  dialog.value?.close()
})
</script>

<template>
  <dialog ref="dialog" class="workspace-dialog" :class="{ 'movable-dialog': movable, 'workspace-drawer': drawer }" :aria-label="title"
    :style="movable ? { transform: `translate(${offset.x}px, ${offset.y}px)` } : undefined"
    @cancel.prevent="emit('close')" @click.self="closeFromBackdrop">
    <div class="dialog-heading" :class="{ 'movable-heading': movable, dragging: drag }"
      @pointerdown="startDrag" @pointermove="moveDrag" @pointerup="stopDrag" @pointercancel="stopDrag" @lostpointercapture="stopDrag">
      <h2>
        <Rank v-if="movable" class="dialog-grip" title="拖动标题栏移动窗口" aria-hidden="true" />
        {{ title }}
      </h2>
      <button class="icon-button" type="button" aria-label="关闭" @click="emit('close')">
        <Close />
      </button>
    </div>
    <slot />
  </dialog>
</template>

<style scoped>
.movable-dialog { padding-top: 0; }
.movable-heading {
  position: sticky;
  top: 0;
  z-index: 3;
  padding: 16px 0 10px;
  background: white;
  cursor: grab;
  touch-action: none;
  user-select: none;
}
.movable-heading.dragging { cursor: grabbing; }
.movable-heading h2 { display: flex; align-items: center; gap: 8px; }
.dialog-grip { width: 17px; height: 17px; color: var(--muted); }
.workspace-dialog.workspace-drawer {
  position: fixed;
  inset: 0 0 0 auto;
  width: min(var(--workspace-drawer-width, 520px), 100%);
  max-width: 100%;
  height: 100dvh;
  max-height: none;
  margin: 0;
  padding: 0;
  border: 0;
  border-inline-start: 1px solid var(--line);
  border-radius: 0;
  background: white;
  overscroll-behavior: contain;
}
.workspace-drawer .dialog-heading {
  position: sticky;
  top: 0;
  z-index: 3;
  margin: 0;
  padding: 12px 16px;
  border-bottom: 1px solid var(--line);
  background: white;
}
</style>
