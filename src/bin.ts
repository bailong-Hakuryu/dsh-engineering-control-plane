#!/usr/bin/env node
import { isAbsolute } from 'node:path'
import { inspectControlPlane } from './doctor.js'

const USAGE = `Usage: dsh-control-plane doctor [--dsh-home <absolute-path>] [--pretty]

Reads and validates the Control Plane database, lease state, Evidence manifest,
Evidence envelopes, and Decision Message consumption records against every
Design Ledger. A schema 1 or 2 database is reported as requiring migration,
together with any Decision Message conflict or corruption it can read that
would make the migration refuse it. This command never creates, migrates,
repairs, clears, or deletes Control Plane state.`

function usageError(message: string): never {
  throw new TypeError(`${message}\n\n${USAGE}`)
}

function parseArguments(argv: readonly string[]): {
  readonly dshHome?: string
  readonly pretty: boolean
  readonly help: boolean
} {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(`${USAGE}\n`)
    return { pretty: false, help: true }
  }
  if (argv[0] !== 'doctor') usageError('The only supported command is doctor.')
  let dshHome: string | undefined
  let pretty = false
  for (let index = 1; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--pretty') {
      pretty = true
      continue
    }
    if (argument === '--dsh-home') {
      if (dshHome !== undefined) usageError('--dsh-home must be specified at most once.')
      const value = argv[index + 1]
      if (value === undefined || value.trim().length === 0 || value.startsWith('-')) {
        usageError('--dsh-home requires an absolute path.')
      }
      if (!isAbsolute(value)) usageError('--dsh-home must be an absolute path.')
      dshHome = value
      index += 1
      continue
    }
    usageError(`Unknown argument '${String(argument)}'.`)
  }
  return { ...dshHome === undefined ? {} : { dshHome }, pretty, help: false }
}

async function main(): Promise<void> {
  const parsed = parseArguments(process.argv.slice(2))
  if (parsed.help) return
  const report = await inspectControlPlane(parsed)
  process.stdout.write(`${JSON.stringify(report, null, parsed.pretty ? 2 : undefined)}\n`)
  process.exitCode = report.ok ? 0 : 1
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 2
})
