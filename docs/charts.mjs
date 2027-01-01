// Draws the benchmark picture of the README from benchmarks.json: node docs/charts.mjs
import fs from 'node:fs'
const here = new URL('.', import.meta.url)
const { requests } = JSON.parse(fs.readFileSync(new URL('benchmarks.json', here), 'utf8'))
const themes = {
  light: { ours: '#a3233a', theirs: '#b4b9b6', text: '#1f2421', soft: '#5b625e', line: '#dfe3e1' },
  dark: { ours: '#e58e9a', theirs: '#5d6461', text: '#edefee', soft: '#a3aaa6', line: '#363b38' },
}
const W = 860, LEFT = 318, RIGHT = 84, ROW = 50, TOP = 78, max = Math.max(...requests.flatMap(r => [r.ours, r.theirs]))
const H = TOP + ROW * requests.length + 14
const n = v => v.toLocaleString('en-US')
const bar = (y, v, fill) => {
  const w = Math.max(5, (v / max) * (W - LEFT - RIGHT))
  return `<path fill="${fill}" d="M${LEFT} ${y}h${(w - 4).toFixed(1)}a4 4 0 0 1 4 4v6a4 4 0 0 1 -4 4h-${(w - 4).toFixed(1)}z"/>`
}
for (const [name, c] of Object.entries(themes)) {
  const rows = requests.map((r, i) => {
    const y = TOP + i * ROW
    const end = v => LEFT + Math.max(5, (v / max) * (W - LEFT - RIGHT)) + 8
    return `<text x="${LEFT - 14}" y="${y + 20}" text-anchor="end" fill="${c.text}">${r.name}</text>
${bar(y, r.ours, c.ours)}<text x="${end(r.ours)}" y="${y + 11.5}" fill="${c.text}" font-weight="600">${n(r.ours)}</text>
${bar(y + 16, r.theirs, c.theirs)}<text x="${end(r.theirs)}" y="${y + 27.5}" fill="${c.soft}">${n(r.theirs)}</text>`
  }).join('\n')
  fs.writeFileSync(new URL(`public/benchmarks-${name}.svg`, here), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Requests per second, Bloodbase and the official service: ${requests.map(r => `${r.name} ${n(r.ours)} and ${n(r.theirs)}`).join('; ')}" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif" font-size="13">
<text x="0" y="20" font-size="16" font-weight="600" fill="${c.text}">Requests per second (more is better)</text>
<rect x="0" y="38" width="12" height="12" rx="3" fill="${c.ours}"/><text x="19" y="48.5" fill="${c.text}">Bloodbase</text>
<rect x="104" y="38" width="12" height="12" rx="3" fill="${c.theirs}"/><text x="123" y="48.5" fill="${c.text}">official service in its container</text>
<path d="M${LEFT} ${TOP - 8}V${H - 10}" stroke="${c.line}"/>
${rows}
</svg>
`)
}
