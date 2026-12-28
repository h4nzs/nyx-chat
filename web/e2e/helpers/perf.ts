// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { Page } from '@playwright/test'

export type PerfMark = { name: string; time: number }
export type PerfMeasure = { name: string; startTime: number; duration: number }
export type PerfNavigation = {
  responseStart: number
  domContentLoadedEventEnd: number
  loadEventEnd: number
  duration: number
}

export type PerfSnapshot = {
  marks: Record<string, number[]>
  measures: Record<string, PerfMeasure[]>
  navigation: PerfNavigation | null
}

export type PerfSample = {
  flow: string
  metric: string
  ms: number
  meta?: Record<string, string | number | boolean>
}

export type PerfSummaryRow = {
  flow: string
  metric: string
  count: number
  min: number
  p50: number
  p95: number
  max: number
  unit: 'ms'
}

const PREFIX = 'nyx:'

function stripPrefix(name: string): string {
  return name.startsWith(PREFIX) ? name.slice(PREFIX.length) : name
}

export async function readPerfSnapshot(page: Page): Promise<PerfSnapshot> {
  return page.evaluate((prefix) => {
    const marks: Record<string, number[]> = {}
    const measures: Record<
      string,
      Array<{ name: string; startTime: number; duration: number }>
    > = {}
    for (const entry of performance.getEntriesByType('mark')) {
      if (!entry.name.startsWith(prefix)) continue
      const name = entry.name.slice(prefix.length)
      ;(marks[name] ??= []).push(entry.startTime)
    }
    for (const entry of performance.getEntriesByType('measure')) {
      if (!entry.name.startsWith(prefix)) continue
      const name = entry.name.slice(prefix.length)
      ;(measures[name] ??= []).push({
        name,
        startTime: entry.startTime,
        duration: entry.duration
      })
    }
    const nav = performance.getEntriesByType('navigation')[0] as
      | PerformanceNavigationTiming
      | undefined
    return {
      marks,
      measures,
      navigation: nav
        ? {
            responseStart: nav.responseStart,
            domContentLoadedEventEnd: nav.domContentLoadedEventEnd,
            loadEventEnd: nav.loadEventEnd,
            duration: nav.duration
          }
        : null
    }
  }, PREFIX)
}

export function newMeasureValues(
  before: PerfSnapshot | null,
  after: PerfSnapshot,
  name: string
): number[] {
  const previous = before?.measures[name]?.length ?? 0
  return (after.measures[name] ?? []).slice(previous).map((entry) => entry.duration)
}

export function newMarkTimes(
  before: PerfSnapshot | null,
  after: PerfSnapshot,
  name: string
): number[] {
  const previous = before?.marks[name]?.length ?? 0
  return (after.marks[name] ?? []).slice(previous)
}

export function latestMeasure(snapshot: PerfSnapshot, name: string): number | undefined {
  const entries = snapshot.measures[name]
  return entries && entries.length > 0 ? entries[entries.length - 1]!.duration : undefined
}

export function latestMark(snapshot: PerfSnapshot, name: string): number | undefined {
  const times = snapshot.marks[name]
  return times && times.length > 0 ? times[times.length - 1] : undefined
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.ceil((p / 100) * sorted.length) - 1
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))]!
}

export function roundMs(value: number): number {
  return Math.round(value * 100) / 100
}

export class PerfReport {
  private readonly samples: PerfSample[] = []

  add(
    flow: string,
    metric: string,
    ms: number,
    meta?: Record<string, string | number | boolean>
  ): void {
    if (!Number.isFinite(ms) || ms < 0) return
    this.samples.push({
      flow,
      metric: stripPrefix(metric),
      ms: roundMs(ms),
      ...(meta ? { meta } : {})
    })
  }

  addMeasures(
    flow: string,
    before: PerfSnapshot | null,
    after: PerfSnapshot,
    names?: string[],
    meta?: Record<string, string | number | boolean>
  ): void {
    const selected = names ?? Object.keys(after.measures)
    for (const name of selected) {
      for (const ms of newMeasureValues(before, after, name)) {
        this.add(flow, name, ms, meta)
      }
    }
  }

  get allSamples(): PerfSample[] {
    return [...this.samples]
  }

  summary(): PerfSummaryRow[] {
    const groups = new Map<string, PerfSample[]>()
    for (const sample of this.samples) {
      const key = `${sample.flow}\u0000${sample.metric}`
      const group = groups.get(key) ?? []
      group.push(sample)
      groups.set(key, group)
    }
    return Array.from(groups.entries())
      .map(([key, group]) => {
        const [flow, metric] = key.split('\u0000') as [string, string]
        const values = group.map((sample) => sample.ms)
        return {
          flow,
          metric,
          count: values.length,
          min: roundMs(Math.min(...values)),
          p50: roundMs(percentile(values, 50)),
          p95: roundMs(percentile(values, 95)),
          max: roundMs(Math.max(...values)),
          unit: 'ms' as const
        }
      })
      .sort((a, b) => a.flow.localeCompare(b.flow) || a.metric.localeCompare(b.metric))
  }

  write(meta: Record<string, unknown>): {
    path: string
    summary: PerfSummaryRow[]
  } {
    const target = path.resolve(process.env.NYX_PERF_REPORT || 'perf-report/results.json')
    const summary = this.summary()
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(
      target,
      `${JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          ...meta,
          samples: this.samples,
          summary
        },
        null,
        2
      )}\n`
    )
    return { path: target, summary }
  }
}

export function formatPerfSummary(summary: PerfSummaryRow[]): string {
  const lines = [
    'Performance flow summary (ms):',
    'flow | metric | n | min | p50 | p95 | max',
    '--- | --- | ---: | ---: | ---: | ---: | ---:'
  ]
  for (const row of summary) {
    lines.push(
      `${row.flow} | ${row.metric} | ${row.count} | ${row.min} | ${row.p50} | ${row.p95} | ${row.max}`
    )
  }
  return lines.join('\n')
}
