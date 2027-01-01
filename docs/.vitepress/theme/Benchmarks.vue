<script setup>
import data from '../../benchmarks.json'
const max = Math.max(...data.requests.flatMap(r => [r.ours, r.theirs]))
const n = v => v.toLocaleString('en-US')
const width = v => ({ width: `calc((100% - 4.5rem) * ${v / max})` })
</script>

<template>
  <div class="tiles">
    <div v-for="t in data.tiles" :key="t.name" class="tile">
      <div class="tile-name">{{ t.name }}</div>
      <div class="tile-value">{{ t.ours }}</div>
      <div class="tile-other">official: {{ t.theirs }}</div>
    </div>
  </div>
  <figure class="chart" aria-label="Requests per second">
    <figcaption>
      <strong>Requests per second</strong> <span>(more is better)</span>
      <span class="legend"><i class="ours" />Bloodbase <i class="theirs" />official service in its container</span>
    </figcaption>
    <div v-for="r in data.requests" :key="r.name" class="row" :title="`${r.name}: Bloodbase ${n(r.ours)}, official ${n(r.theirs)} (${(r.ours / r.theirs).toFixed(1)} times)`">
      <div class="label">{{ r.name }}</div>
      <div class="bars">
        <div class="line"><span class="bar ours" :style="width(r.ours)" /><b>{{ n(r.ours) }}</b></div>
        <div class="line"><span class="bar theirs" :style="width(r.theirs)" /><em>{{ n(r.theirs) }}</em></div>
      </div>
    </div>
  </figure>
</template>

<style scoped>
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px; margin: 24px 0; }
.tile { border: 1px solid var(--vp-c-divider); border-radius: 10px; padding: 16px 18px; }
.tile-name, .tile-other { font-size: 13px; line-height: 1.45; color: var(--vp-c-text-2); }
.tile-value { font-size: 30px; line-height: 1.3; font-weight: 650; color: var(--vp-c-text-1); }
.chart { margin: 24px 0; border: 1px solid var(--vp-c-divider); border-radius: 10px; padding: 18px; }
figcaption { font-size: 14px; margin-bottom: 14px; color: var(--vp-c-text-1); }
figcaption span { color: var(--vp-c-text-2); }
.legend { display: block; margin-top: 6px; }
.legend i { display: inline-block; width: 11px; height: 11px; border-radius: 3px; margin: 0 6px 0 0; vertical-align: -1px; }
.legend i.theirs { margin-left: 14px; }
.ours { background: var(--bar-ours); }
.theirs { background: var(--bar-theirs); }
.row { display: grid; grid-template-columns: 250px 1fr; gap: 4px 16px; padding: 7px 0; align-items: center; border-radius: 6px; }
.row:hover { background: var(--vp-c-bg-soft); }
.label { font-size: 14px; line-height: 1.35; text-align: right; color: var(--vp-c-text-1); }
.line { display: flex; align-items: center; gap: 8px; height: 16px; font-size: 13px; font-variant-numeric: tabular-nums; }
.bar { display: block; height: 14px; border-radius: 0 4px 4px 0; min-width: 4px; }
.line em { font-style: normal; color: var(--vp-c-text-2); }
@media (max-width: 640px) { .row { grid-template-columns: 1fr; } .label { text-align: left; } }
</style>
