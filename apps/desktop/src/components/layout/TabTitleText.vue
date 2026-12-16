<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { middleEllipsisKeepingTail, middleEllipsisToWidth } from "@/lib/tabs/middleEllipsisToWidth";

/**
 * A tab label that shortens its *middle* only when it genuinely does not fit,
 * the way DataGrip elides long object names (`add_proce...ons_policy`).
 *
 * Widths come from a DOM probe carrying the label's own inherited style, not
 * from a canvas: `canvas.measureText` ignores letter-spacing and falls back to
 * a different font than the browser renders with, so it reports text wider than
 * it actually is. That made labels that fit exactly — `HMCS`, `AAA` — elide.
 *
 * The invisible sizer keeps the intrinsic width of the full text, so the tab's
 * own width never depends on the shortened copy. Without it, shortening the
 * label would narrow the tab, which would shorten the label again — the tab
 * would shrink every frame.
 */
const props = defineProps<{
  text: string;
  /** Keep the trailing ` (DDL)` marker of an object-source tab intact. */
  keepTail?: boolean;
}>();

/** Absorbs fractional-pixel rounding: a label as wide as its box is a fit. */
const FIT_TOLERANCE_PX = 1;

const host = ref<HTMLElement | null>(null);
const probe = ref<HTMLElement | null>(null);
const display = ref(props.text);
let observer: ResizeObserver | undefined;
let frame = 0;

function measure(candidate: string): number {
  const node = probe.value;
  if (!node) return 0;
  node.textContent = candidate;
  return node.getBoundingClientRect().width;
}

function update() {
  const available = host.value?.getBoundingClientRect().width ?? 0;
  // Not laid out yet: keep the full text and let the next pass decide.
  if (!available) {
    display.value = props.text;
    return;
  }
  const budget = available + FIT_TOLERANCE_PX;
  display.value = props.keepTail ? middleEllipsisKeepingTail(props.text, budget, measure) : middleEllipsisToWidth(props.text, budget, measure);
  // The probe is a measuring stick, not content.
  if (probe.value) probe.value.textContent = "";
}

function scheduleUpdate() {
  if (frame) return;
  const run = () => {
    frame = 0;
    update();
  };
  frame = typeof requestAnimationFrame === "function" ? requestAnimationFrame(run) : window.setTimeout(run, 0);
}

watch([() => props.text, () => props.keepTail], () => scheduleUpdate(), { flush: "post" });

onMounted(() => {
  if (typeof ResizeObserver !== "undefined" && host.value) {
    observer = new ResizeObserver(() => scheduleUpdate());
    observer.observe(host.value);
  }
  // The first pass can land before the tab strip settles; measure again on the
  // next frame so a momentarily narrow box cannot stick an elided label.
  scheduleUpdate();
});

onBeforeUnmount(() => {
  observer?.disconnect();
  observer = undefined;
  if (frame && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
  frame = 0;
});
</script>

<template>
  <span ref="host" class="tab-title-text">
    <span class="tab-title-text__sizer" aria-hidden="true">{{ text }}</span>
    <span ref="probe" class="tab-title-text__probe" aria-hidden="true" />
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

/* Off-flow measuring stick: inherits the label's font and spacing.
 * `width: max-content` keeps the reading from being clamped by the label's own
 * box, so text wider than the tab still reports its true width. */
.tab-title-text__probe {
  position: absolute;
  inset-block-start: 0;
  inset-inline-start: 0;
  width: max-content;
  visibility: hidden;
  white-space: pre;
  pointer-events: none;
}

.tab-title-text__display {
  position: absolute;
  inset-block: 0;
  inset-inline-start: 0;
  overflow: hidden;
  white-space: nowrap;
}
</style>
