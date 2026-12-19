// Run from the repo root. Build the actual host reader, then time it in a fresh
// process so neither the fixture nor the bundler contributes to peak RSS.
const { buildSync } = require('esbuild')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { randomUUID } = require('node:crypto')

async function measure(uuid) {
  const { searchHostTranscripts } = require(join(process.env.CLAUDE_CONFIG_DIR, 'host.cjs'))
  let last = performance.now()
  let gap = 0
  const tick = () => {
    const now = performance.now()
    gap = Math.max(gap, now - last)
    last = now
  }
  const timer = setInterval(tick, 5)
  const start = performance.now()
  const { counts } = await searchHostTranscripts([uuid], 'needle', 44, 72)
  tick()
  clearInterval(timer)
  console.log(
    JSON.stringify({
      ms: Math.round(last - start),
      peakMiB: Math.round(process.resourceUsage().maxRSS / 1024),
      maxTimerGapMs: Math.round(gap),
      matchingLines: counts.get(uuid) ?? 0
    })
  )
}

function benchmark() {
  const root = fs.mkdtempSync(join(tmpdir(), 'vivarium-search-'))
  try {
    buildSync({
      entryPoints: ['src/main/host.ts'],
      bundle: true,
      platform: 'node',
      outfile: join(root, 'host.cjs')
    })
    const uuid = randomUUID()
    const dir = join(root, 'projects', 'sample')
    fs.mkdirSync(dir, { recursive: true })
    const line = (s) => JSON.stringify({ text: s.padEnd(1012, '.') }) + '\n'
    const block = line('needle twice needle') + line('ordinary row').repeat(1023)
    const file = join(dir, uuid + '.jsonl')
    for (let i = 0; i < 64; i++) fs.appendFileSync(file, block)
    console.log('64 MiB JSONL · 65,536 lines · 64 matching lines · 5 ms timer')
    for (let i = 0; i < 5; i++) {
      const result = spawnSync(process.execPath, [__filename, uuid], {
        env: { ...process.env, CLAUDE_CONFIG_DIR: root },
        stdio: 'inherit'
      })
      if (result.status !== 0) throw result.error ?? new Error('Benchmark failed')
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

if (process.argv[2]) measure(process.argv[2])
else benchmark()
