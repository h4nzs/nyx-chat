// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  if (index === -1) return fallback
  const value = process.argv[index + 1]
  if (value === undefined || value.startsWith('--')) {
    console.error(`verify-required-tests: --${name} requires a value`)
    process.exit(2)
  }
  return value
}

export function flattenTests(report) {
  const rows = []
  const walk = (suite, ancestors, depth) => {
    const isFileSuite = depth === 0
    const titles = isFileSuite ? ancestors : [...ancestors, suite.title]
    for (const spec of suite.specs ?? []) {
      const file = path.basename(spec.file ?? suite.file ?? '')
      const title = [...titles, spec.title].filter(Boolean).join(' › ')
      for (const test of spec.tests ?? []) {
        const skip = (test.annotations ?? []).find((a) => a.type === 'skip')
        rows.push({
          file,
          title,
          projectName: test.projectName,
          status: test.status,
          skipReason: skip?.description ?? null
        })
      }
    }
    for (const child of suite.suites ?? []) walk(child, titles, depth + 1)
  }
  for (const suite of report.suites ?? []) walk(suite, [], 0)
  return rows
}

function reasonAllowed(reason, patterns) {
  if (!reason) return false
  return patterns.some((pattern) => {
    try {
      return new RegExp(pattern, 'i').test(reason)
    } catch {
      return reason.toLowerCase().includes(String(pattern).toLowerCase())
    }
  })
}

export function evaluate(report, manifest, project, snapshot = null, coreFiles = null) {
  const config = manifest.projects?.[project]
  if (!config) return [`manifest has no project "${project}"`]

  const core = Array.isArray(coreFiles) ? new Set(coreFiles) : null
  const inCore = (file) => !core || core.has(file)
  const all = flattenTests(report)
  const tests = all.filter((t) => t.projectName === project)
  const violations = []

  const snapshotExpected = snapshot?.projects?.[project]
  if (snapshot && !Array.isArray(snapshotExpected)) {
    violations.push(`snapshot does not contain project "${project}"`)
  } else if (Array.isArray(snapshotExpected)) {
    const expectedKeys = [
      ...new Set(snapshotExpected.filter((key) => inCore(key.split('::')[0])))
    ].sort()
    const actualKeys = [...new Set(tests.map((t) => `${t.file}::${t.title}`))]
      .filter((key) => inCore(key.split('::')[0]))
      .sort()
    for (const key of expectedKeys) {
      if (!actualKeys.includes(key)) {
        violations.push(`test missing from suite (recorded in snapshot): ${key}`)
      }
    }
    for (const key of actualKeys) {
      if (!expectedKeys.includes(key)) {
        violations.push(
          `new/changed test not in snapshot yet: ${key} — run \`pnpm --filter nyx-web run test:e2e:snapshot\``
        )
      }
    }
    if (!core && (config.minTotal ?? 0) !== expectedKeys.length) {
      violations.push(
        `minTotal ${config.minTotal ?? 0} does not match the number of tests in the snapshot (${expectedKeys.length}); ` +
          'update the manifest together with the snapshot'
      )
    }
  }

  const expectedTotal = core
    ? (snapshotExpected ?? []).filter((key) => inCore(key.split('::')[0])).length
    : (config.minTotal ?? 0)
  if (tests.length < expectedTotal) {
    violations.push(
      `only ${tests.length} tests collected for project "${project}", expected at least ${expectedTotal} ` +
        '(missing spec, new testIgnore, or config narrowing the suite?)'
    )
  }

  for (const required of (config.mustPass ?? []).filter((r) => inCore(r.file))) {
    const match = tests.find((t) => t.file === required.file && t.title === required.title)
    if (!match) {
      violations.push(`required test missing from suite: ${required.file} › ${required.title}`)
    } else if (match.status === 'skipped') {
      violations.push(
        `required test skipped: ${required.file} › ${required.title} ` +
          `(reason: ${match.skipReason ?? 'no reason'})`
      )
    } else if (match.status === 'unexpected' || match.status === 'flaky') {
      violations.push(`required test ${match.status}: ${required.file} › ${required.title}`)
    }
  }

  const allowedReasons = config.allowedSkipReasons ?? []
  for (const test of tests.filter((t) => inCore(t.file))) {
    if (test.status !== 'skipped') continue
    if (!test.skipReason) {
      violations.push(`skip without a written reason: ${test.file} › ${test.title}`)
      continue
    }
    if (!reasonAllowed(test.skipReason, allowedReasons)) {
      violations.push(
        `skip with a reason not allowed by the manifest: ${test.file} › ${test.title} ` +
          `(reason: "${test.skipReason}")`
      )
    }
  }

  return violations
}

export function evaluateQuarantine(report, quarantine, today = new Date()) {
  const violations = []
  const tests = flattenTests(report)
  for (const entry of quarantine.entries ?? []) {
    const label = `${entry.file ?? '?'} › ${entry.title ?? '?'}`
    for (const field of ['file', 'title', 'owner', 'reason', 'expires']) {
      if (!entry[field] || typeof entry[field] !== 'string') {
        violations.push(`quarantine missing "${field}": ${label}`)
      }
    }
    const expires = Date.parse(entry.expires ?? '')
    if (Number.isNaN(expires)) {
      violations.push(`quarantine with an invalid expiry date: ${label} (${entry.expires})`)
    } else if (expires < today.getTime()) {
      violations.push(
        `quarantine expired: ${label} (${entry.expires}) — fix the test or remove the entry`
      )
    }
    const test = tests.find((t) => t.file === entry.file && t.title === entry.title)
    if (!test) {
      violations.push(`quarantine points at a test missing from the report: ${label}`)
    } else if (test.status !== 'skipped') {
      violations.push(
        `quarantined test still runs (${test.status}): ${label} — mark it skipped with reason "quarantine: <owner>"`
      )
    } else if (!(test.skipReason ?? '').toLowerCase().includes('quarantine')) {
      violations.push(`quarantined test skipped without reason "quarantine: …": ${label}`)
    }
  }
  return violations
}

function summarize(report, project) {
  const tests = flattenTests(report).filter((t) => t.projectName === project)
  const skipped = tests.filter((t) => t.status === 'skipped')
  console.log(
    `verify-required-tests: project "${project}" — ${tests.length} tests, ` +
      `${tests.filter((t) => t.status === 'expected').length} expected, ${skipped.length} skipped`
  )
  for (const test of skipped) {
    console.log(`  ⏭️  ${test.file} › ${test.title} — ${test.skipReason ?? 'NO REASON'}`)
  }
}

function selfTest() {
  const manifest = {
    projects: {
      demo: {
        minTotal: 2,
        mustPass: [{ file: 'required.spec.ts', title: 'Group › must run' }],
        allowedSkipReasons: ['WebTransport is not available']
      }
    }
  }

  const makeReport = (tests) => ({
    suites: [
      {
        title: 'suite.spec.ts',
        file: 'suite.spec.ts',
        specs: tests.map((t) => ({
          title: t.title,
          file: t.file ?? 'suite.spec.ts',
          tests: [
            {
              projectName: 'demo',
              status: t.status ?? 'expected',
              annotations: t.reason ? [{ type: 'skip', description: t.reason }] : []
            }
          ]
        }))
      }
    ]
  })

  const cases = [
    {
      name: 'all expected',
      report: makeReport([
        { file: 'required.spec.ts', title: 'Group › must run' },
        { title: 'other' }
      ]),
      expectFail: false
    },
    {
      name: 'skip with an allowed reason',
      report: makeReport([
        { file: 'required.spec.ts', title: 'Group › must run' },
        {
          title: 'other',
          status: 'skipped',
          reason: 'WebTransport is not available in this environment'
        }
      ]),
      expectFail: false
    },
    {
      name: 'required test skipped',
      report: makeReport([
        {
          file: 'required.spec.ts',
          title: 'Group › must run',
          status: 'skipped',
          reason: 'WebTransport is not available'
        },
        { title: 'other' }
      ]),
      expectFail: true
    },
    {
      name: 'skip without a reason',
      report: makeReport([
        { file: 'required.spec.ts', title: 'Group › must run' },
        { title: 'other', status: 'skipped' }
      ]),
      expectFail: true
    },
    {
      name: 'skip with a new reason not yet allowed',
      report: makeReport([
        { file: 'required.spec.ts', title: 'Group › must run' },
        { title: 'other', status: 'skipped', reason: 'environment is busy' }
      ]),
      expectFail: true
    },
    {
      name: 'required test missing',
      report: makeReport([{ file: 'required.spec.ts', title: 'Group › renamed' }]),
      expectFail: true
    },
    {
      name: 'test count shrinks',
      report: makeReport([{ file: 'required.spec.ts', title: 'Group › must run' }]),
      expectFail: true
    },
    {
      name: 'describe titles from the real report are counted too',
      report: {
        suites: [
          {
            title: 'required.spec.ts',
            file: 'required.spec.ts',
            specs: [],
            suites: [
              {
                title: 'Group',
                file: 'required.spec.ts',
                specs: ['must run', 'other'].map((title) => ({
                  title,
                  file: 'required.spec.ts',
                  tests: [{ projectName: 'demo', status: 'expected', annotations: [] }]
                }))
              }
            ]
          }
        ]
      },
      expectFail: false
    }
  ]

  const snapshotManifest = {
    projects: { demo: { minTotal: 2, mustPass: [], allowedSkipReasons: [] } }
  }
  const matchingSnapshot = {
    projects: { demo: ['required.spec.ts::Group › must run', 'suite.spec.ts::other'] }
  }
  const baseReport = () =>
    makeReport([{ file: 'required.spec.ts', title: 'Group › must run' }, { title: 'other' }])
  const snapshotCases = [
    {
      name: 'snapshot matches',
      report: baseReport(),
      snapshot: matchingSnapshot,
      expectFail: false
    },
    {
      name: 'test missing from suite though recorded in snapshot',
      report: makeReport([{ file: 'required.spec.ts', title: 'Group › must run' }]),
      snapshot: matchingSnapshot,
      expectFail: true
    },
    {
      name: 'new test not in snapshot yet',
      report: makeReport([
        { file: 'required.spec.ts', title: 'Group › must run' },
        { title: 'other' },
        { title: 'new' }
      ]),
      snapshot: matchingSnapshot,
      expectFail: true
    },
    {
      name: 'minTotal out of sync with snapshot',
      report: baseReport(),
      snapshot: matchingSnapshot,
      manifest: { projects: { demo: { minTotal: 3, mustPass: [], allowedSkipReasons: [] } } },
      expectFail: true
    },
    {
      name: 'core mode: only core tests in report, passes',
      report: makeReport([{ file: 'core.spec.ts', title: 'core' }]),
      snapshot: {
        projects: { demo: ['core.spec.ts::core', 'other.spec.ts::other'] }
      },
      manifest: {
        projects: {
          demo: {
            minTotal: 2,
            mustPass: [{ file: 'core.spec.ts', title: 'core' }],
            allowedSkipReasons: []
          }
        }
      },
      coreFiles: ['core.spec.ts'],
      expectFail: false
    },
    {
      name: 'core mode: core test missing from report',
      report: makeReport([{ file: 'other.spec.ts', title: 'other' }]),
      snapshot: {
        projects: { demo: ['core.spec.ts::core', 'other.spec.ts::other'] }
      },
      manifest: {
        projects: {
          demo: {
            minTotal: 2,
            mustPass: [{ file: 'core.spec.ts', title: 'core' }],
            allowedSkipReasons: []
          }
        }
      },
      coreFiles: ['core.spec.ts'],
      expectFail: true
    }
  ]

  let failed = 0
  for (const testCase of cases) {
    const violations = evaluate(testCase.report, manifest, 'demo')
    const got = violations.length > 0
    const ok = got === testCase.expectFail
    if (!ok) failed += 1
    console.log(`${ok ? '✓' : '✗'} self-test: ${testCase.name} → ${got ? 'rejects' : 'passes'}`)
    if (!ok) console.log(`   violations: ${JSON.stringify(violations)}`)
  }
  const today = new Date('2026-11-05T00:00:00Z')
  const quarantineBase = {
    file: 'required.spec.ts',
    title: 'Group › must run',
    owner: '@han',
    reason: 'flaky during rotation',
    expires: '2026-11-30'
  }
  const quarantineCases = [
    {
      name: 'valid quarantine (reasoned skip, not expired)',
      entries: [quarantineBase],
      report: makeReport([
        {
          file: 'required.spec.ts',
          title: 'Group › must run',
          status: 'skipped',
          reason: 'quarantine: @han — flaky during rotation'
        },
        { title: 'other' }
      ]),
      expectFail: false
    },
    {
      name: 'expired quarantine',
      entries: [{ ...quarantineBase, expires: '2026-11-04' }],
      report: makeReport([
        {
          file: 'required.spec.ts',
          title: 'Group › must run',
          status: 'skipped',
          reason: 'quarantine: @han — flaky during rotation'
        },
        { title: 'other' }
      ]),
      expectFail: true
    },
    {
      name: 'quarantine points at a missing test',
      entries: [{ ...quarantineBase, title: 'Group › already deleted' }],
      report: makeReport([{ title: 'other' }, { title: 'other 2' }]),
      expectFail: true
    },
    {
      name: 'quarantined test still runs',
      entries: [quarantineBase],
      report: makeReport([
        { file: 'required.spec.ts', title: 'Group › must run' },
        { title: 'other' }
      ]),
      expectFail: true
    }
  ]

  for (const testCase of quarantineCases) {
    const violations = evaluateQuarantine(testCase.report, { entries: testCase.entries }, today)
    const got = violations.length > 0
    const ok = got === testCase.expectFail
    if (!ok) failed += 1
    console.log(
      `${ok ? '✓' : '✗'} quarantine self-test: ${testCase.name} → ${got ? 'rejects' : 'passes'}`
    )
    if (!ok) console.log(`   violations: ${JSON.stringify(violations)}`)
  }

  for (const testCase of snapshotCases) {
    const violations = evaluate(
      testCase.report,
      testCase.manifest ?? snapshotManifest,
      'demo',
      testCase.snapshot,
      testCase.coreFiles ?? null
    )
    const got = violations.length > 0
    const ok = got === testCase.expectFail
    if (!ok) failed += 1
    console.log(
      `${ok ? '✓' : '✗'} snapshot self-test: ${testCase.name} → ${got ? 'rejects' : 'passes'}`
    )
    if (!ok) console.log(`   violations: ${JSON.stringify(violations)}`)
  }

  const totalCases = cases.length + quarantineCases.length + snapshotCases.length
  if (failed > 0) {
    console.error(
      `✗ self-test gate failed: ${failed}/${totalCases} scenarios did not match expectations`
    )
    process.exit(1)
  }
  console.log(`✓ self-test gate: ${totalCases}/${totalCases} scenarios matched expectations`)
}

const isCli = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href
if (!isCli) {
  // Imported as a module (snapshot writer): do not run the CLI.
} else if (process.argv.includes('--self-test')) {
  selfTest()
} else {
  const project = arg('project', null)
  if (!project) {
    console.error(
      'verify-required-tests: --project is required (e.g. --project chromium) or use --self-test'
    )
    process.exit(2)
  }
  const reportPath = path.resolve(arg('report', 'playwright-report/results.json'))
  const manifestPath = path.resolve(arg('manifest', 'e2e/required-tests.json'))
  const snapshotPath = path.resolve(arg('snapshot', 'e2e/required-tests.snapshot.json'))

  let report
  let manifest
  let snapshot
  try {
    report = JSON.parse(readFileSync(reportPath, 'utf8'))
  } catch (error) {
    console.error(`verify-required-tests: failed to read report ${reportPath} — ${error.message}`)
    process.exit(2)
  }
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    console.error(
      `verify-required-tests: failed to read manifest ${manifestPath} — ${error.message}`
    )
    process.exit(2)
  }
  try {
    snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'))
  } catch (error) {
    console.error(
      `verify-required-tests: failed to read snapshot ${snapshotPath} — ${error.message}`
    )
    process.exit(2)
  }

  let coreFiles = null
  if (process.argv.includes('--core')) {
    const corePath = path.resolve(arg('core-specs', 'e2e/core-specs.json'))
    try {
      coreFiles = JSON.parse(readFileSync(corePath, 'utf8')).specs
    } catch (error) {
      console.error(
        `verify-required-tests: failed to read core spec list ${corePath} — ${error.message}`
      )
      process.exit(2)
    }
    if (!Array.isArray(coreFiles) || coreFiles.length === 0) {
      console.error(`verify-required-tests: core spec list ${corePath} is empty or not an array`)
      process.exit(2)
    }
  }

  summarize(report, project)
  let violations = evaluate(report, manifest, project, snapshot, coreFiles)

  const quarantinePath = path.resolve(arg('quarantine', 'e2e/quarantine.json'))
  let quarantine = { entries: [] }
  try {
    quarantine = JSON.parse(readFileSync(quarantinePath, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error(
        `verify-required-tests: failed to read quarantine ${quarantinePath} — ${error.message}`
      )
      process.exit(2)
    }
  }
  violations = violations.concat(evaluateQuarantine(report, quarantine))
  if (violations.length > 0) {
    for (const violation of violations) console.error(`✗ ${violation}`)
    console.error(
      `✗ E2E required-test gate (${project}${coreFiles ? ' — core suite' : ''}): ${violations.length} violations — ` +
        'a green suite must not mean "the tests did not run". Fix the cause or, if the skip is valid, ' +
        'add its reason to e2e/required-tests.json in the same PR.'
    )
    process.exit(1)
  }
  console.log(
    `✓ E2E required-test gate (${project}${coreFiles ? ' — core suite' : ''}): ` +
      'all required tests ran, all skips reasoned and allowed'
  )
}
