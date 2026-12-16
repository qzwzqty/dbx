<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { middleEllipsisKeepingTail, middleEllipsisToWidth } from "@/lib/tabs/middleEllipsisToWidth";

/**
 * A tab label that shortens its *middle* when it does not fit, the way DataGrip
 * elides long object names (`add_proce...ons_policy`).
 *
 * The invisible sizer keeps the intrinsic width of the full text, so the tab's
 * own width never depends on the shortened copy. Without it, shortening the
 * label would narrow the tab, which would shorten the label again — the tab
 * would shrink every frame. An uncapped tab therefore sizes to the full text and
 * is never elided; only a tab capped by `--tab-max-width` shortens.
 */
const props = defineProps<{
  text: string;
  /** Keep the trailing ` (DDL)` marker of an object-source tab intact. */
  keepTail?: boolean;
}>();

const host = ref<HTMLElement | null>(null);
const sizer = ref<HTMLElement | null>(null);
const display = ref(props.text);
let observer: ResizeObserver | undefined;
let canvas: HTMLCanvasElement | undefined;

function measure(candidate: string): number {
  const node = sizer.value;
  if (!node) return 0;
  if (!canvas) canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) return 0;
  const style = getComputedStyle(node);
  context.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  return context.measureText(candidate).width;
}

function update() {
  const available = host.value?.clientWidth ?? 0;
  if (!available) {
    display.value = props.text;
    return;
  }
  display.value = props.keepTail ? middleEllipsisKeepingTail(props.text, available, measure) : middleEllipsisToWidth(props.text, available, measure);
}

watch([() => props.text, () => props.keepTail], () => update(), { flush: "post" });

onMounted(() => {
  if (typeof ResizeObserver !== "undefined" && host.value) {
    observer = new ResizeObserver(() => update());
    observer.observe(host.value);
  }
  update();
});

onBeforeUnmount(() => {
  observer?.disconnect();
  observer = undefined;
});
</script>

<template>
  <span ref="host" class="tab-title-text">
    <span ref="sizer" class="tab-title-text__sizer" aria-hidden="true">{{ text }}</span>
    <span class="tab-title-text__display" aria-hidden="true">{{ display }}</span>
    <span class="sr-only">{{ text }}</span>
  </span>
</template>

<style scoped>
.tab-title-text {
  position: relative;
  display: inline-block;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  white-space: nowrap;
  vertical-align: bottom;
}

/* Invisible, but still what decides the label's intrinsic width. */
.tab-title-text__sizer {
  display: inline-block;
  white-space: nowrap;
  visibility: hidden;
}

.tab-title-text__display {
  position: absolute;
  inset-block: 0;
  inset-inline-start: 0;
  overflow: hidden;
  white-space: nowrap;
}
</style>
