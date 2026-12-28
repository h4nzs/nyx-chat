#!/usr/bin/env node
// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Print the p50/p95 table from a perf run as Markdown (for CI logs and summary).
import { readFileSync } from 'node:fs'

const file = process.argv[2] || 'perf-report/results.json'
const report = JSON.parse(readFileSync(file, 'utf8'))
const summary = Array.isArray(report.summary) ? report.summary : []

console.log('### NYX real-flow performance (production build)\n')
console.log(`Generated: ${report.generatedAt ?? 'unknown'}`)
console.log(`Stack: ${report.baseURL ?? 'unknown'}`)
console.log('')
console.log('| Flow | Metric | n | min ms | p50 ms | p95 ms | max ms |')
console.log('| --- | --- | ---: | ---: | ---: | ---: | ---: |')
for (const row of summary) {
  console.log(
    `| ${row.flow} | ${row.metric} | ${row.count} | ${row.min} | ${row.p50} | ${row.p95} | ${row.max} |`
  )
}
if (summary.length === 0) {
  console.log('| - | - | 0 | - | - | - | - |')
}
