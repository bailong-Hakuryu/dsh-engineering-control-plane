import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { runInNewContext } from 'node:vm'

const execute = promisify(execFile)
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const harnessRoot = resolve(projectRoot, '..', 'deepseek-harness-latest')
const harnessCli = join(harnessRoot, 'apps', 'cli', 'lib', 'bin.js')
const temporaryRoot = await mkdtemp(join(tmpdir(), 'dsh-control-plane-profile-smoke-'))
const artifactRoot = join(temporaryRoot, 'artifacts')
const repositoryRoot = join(temporaryRoot, 'repository')
const dshHome = join(temporaryRoot, 'dsh-home')
const npmCache = join(temporaryRoot, 'npm-cache')
const commandEnvironment = { ...process.env, DSH_HOME: dshHome }

function executeNpm(args, options) {
  if (process.platform === 'win32') {
    const npmCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
    return execute(process.execPath, [npmCli, ...args], options)
  }
  return execute('npm', args, options)
}

function parseTrailingJsonArray(output) {
  for (let index = output.lastIndexOf('['); index >= 0; index = output.lastIndexOf('[', index - 1)) {
    try {
      const value = JSON.parse(output.slice(index).trim())
      if (Array.isArray(value)) return value
    } catch {
      // npm lifecycle output may precede the final --json payload.
    }
  }
  throw new Error('Control Plane npm pack did not emit a trailing JSON array')
}

async function packControlPlane() {
  const result = await executeNpm([
    '--cache', npmCache,
    'pack',
    '--json',
    '--pack-destination', artifactRoot,
  ], {
    cwd: projectRoot,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  })
  const manifest = parseTrailingJsonArray(result.stdout)
  const filename = manifest[0]?.filename
  assert.equal(typeof filename, 'string', 'Control Plane npm pack returned no filename')
  const tarball = join(artifactRoot, filename)
  await access(tarball)
  return tarball
}

async function runHarness(args) {
  return execute(process.execPath, [harnessCli, ...args], {
    cwd: repositoryRoot,
    env: commandEnvironment,
    windowsHide: true,
    timeout: 180_000,
    maxBuffer: 64 * 1024 * 1024,
  })
}

/**
 * Browser acceptance for the Mission cards: the Web boot graph must list the
 * package's client, and the served file must be its loader-wrapped factory.
 */
async function assertToolCardClientServed(html, pageUrl, cookie, packageName) {
  const marker = `"id":"${packageName}","url":"`
  const start = html.indexOf(marker)
  assert.notEqual(start, -1, `Harness Web boot graph omitted the ${packageName} tool-card client`)
  const entryUrl = html.slice(start + marker.length, html.indexOf('"', start + marker.length))
  const served = await fetch(new URL(entryUrl, pageUrl), {
    ...cookie === undefined ? {} : { headers: { cookie } },
    signal: AbortSignal.timeout(15_000),
  })
  assert.equal(served.ok, true, `${packageName} client bundle returned HTTP ${served.status}`)
  const bundleSource = await served.text()
  const factoryHead = /window\.__ModuleLoader__\.load\(\{\s*id: "([^"]+)"/u.exec(bundleSource)
  assert.equal(factoryHead?.[1], packageName, `${packageName} client bundle is not a loader factory artifact`)
  const registrations = []
  runInNewContext(bundleSource, {
    window: { __ModuleLoader__: { load: (entry) => registrations.push(entry) } },
  })
  assert.equal(registrations.length, 1, `${packageName} client bundle must register one module`)
  const clientExports = registrations[0].factory((id) => {
    if (id === 'react') return { createElement: () => null, useState: (value) => [value, () => {}] }
    throw new Error(`unexpected web-client module request: ${id}`)
  })
  const registeredCards = []
  clientExports.apply({
    effect: (fn) => { fn() },
    slots: {
      inject: (_slot, register) => register(),
      register: (options) => {
        registeredCards.push(options.key)
        return () => {}
      },
    },
    locale: { register: () => () => {} },
  })
  assert.deepEqual(registeredCards.sort(), [
    'mission_cancel',
    'mission_decide',
    'mission_resume',
    'mission_rework',
    'mission_start',
    'mission_status',
  ])
}

async function bootAndProbeWeb() {
  const child = spawn(process.execPath, [
    harnessCli,
    'web',
    '--no-open',
    '--host', '127.0.0.1',
    '--port', '0',
  ], {
    cwd: repositoryRoot,
    env: commandEnvironment,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  let settled = false

  const stop = () => {
    if (!child.killed) child.kill('SIGTERM')
  }

  try {
    await new Promise((resolveReady, rejectReady) => {
      const timer = setTimeout(() => {
        stop()
        rejectReady(new Error(`Harness Web did not become ready:\n${output.slice(-64_000)}`))
      }, 90_000)

      const inspect = async (chunk) => {
        output += chunk.toString()
        const match = output.match(/https?:\/\/[^\s]+/u)
        if (settled || match === null) return
        settled = true
        try {
          const url = new URL(match[0].replace(/[),.;]+$/u, ''))
          url.hash = ''
          let response = await fetch(url, {
            redirect: 'manual',
            signal: AbortSignal.timeout(15_000),
          })
          let cookie
          if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get('location')
            cookie = response.headers.get('set-cookie')?.split(';', 1)[0]
            assert.notEqual(location, null, 'Harness Web authentication redirect omitted Location')
            assert.notEqual(cookie, undefined, 'Harness Web authentication redirect omitted its cookie')
            response = await fetch(new URL(location, url), {
              headers: { cookie },
              signal: AbortSignal.timeout(15_000),
            })
          }
          assert.equal(response.ok, true, `Harness Web returned HTTP ${response.status}`)
          const body = await response.text()
          assert.match(body, /<html|<!doctype html/iu)
          await assertToolCardClientServed(body, url, cookie, 'dsh-engineering-control-plane')
          const dbPath = join(dshHome, 'control-plane', 'control-plane.sqlite')
          const waitDeadline = Date.now() + 15_000
          let dbReady = false
          while (Date.now() < waitDeadline) {
            try {
              await access(dbPath)
              dbReady = true
              break
            } catch {
              await new Promise(resolveDelay => setTimeout(resolveDelay, 100))
            }
          }
          assert.doesNotMatch(output, /read-only Safe Mode|READ_ONLY_SAFE/u, `Control Plane entered Safe Mode during Web boot:\n${output}`)
          if (!dbReady) {
            const entries = await readdir(dshHome).catch(() => [])
            throw new Error(`Control Plane database was not created at ${dbPath} within 15s. dshHome entries=${JSON.stringify(entries)}\nWeb output:\n${output.slice(-16_000)}`)
          }
          clearTimeout(timer)
          resolveReady()
        } catch (error) {
          clearTimeout(timer)
          rejectReady(error)
        }
      }

      child.stdout.on('data', inspect)
      child.stderr.on('data', inspect)
      child.once('error', (error) => {
        clearTimeout(timer)
        rejectReady(error)
      })
      child.once('exit', (code, signal) => {
        if (settled) return
        clearTimeout(timer)
        rejectReady(new Error(
          `Harness Web exited before readiness (code=${code}, signal=${signal}):\n${output.slice(-64_000)}`,
        ))
      })
    })
  } finally {
    stop()
    await new Promise(resolveExit => {
      if (child.exitCode !== null || child.signalCode !== null) resolveExit()
      else child.once('exit', resolveExit)
    })
  }
  return output
}

try {
  await access(harnessCli)
  await mkdir(artifactRoot)
  await mkdir(repositoryRoot)
  await writeFile(join(repositoryRoot, 'package.json'), `${JSON.stringify({
    name: 'dsh-control-plane-profile-smoke-fixture',
    version: '1.0.0',
    private: true,
    type: 'module',
    scripts: {
      test: 'node -e "process.exit(0)"',
      typecheck: 'node -e "process.exit(0)"',
      build: 'node -e "process.exit(0)"',
    },
  }, null, 2)}\n`, 'utf8')
  await writeFile(join(repositoryRoot, 'index.js'), 'export const ready = true\n', 'utf8')
  await execute('git', ['init', '-b', 'main'], { cwd: repositoryRoot, windowsHide: true })
  await execute('git', ['config', 'user.email', 'profile-smoke@example.invalid'], {
    cwd: repositoryRoot,
    windowsHide: true,
  })
  await execute('git', ['config', 'user.name', 'Profile Smoke'], {
    cwd: repositoryRoot,
    windowsHide: true,
  })
  await execute('git', ['add', '.'], { cwd: repositoryRoot, windowsHide: true })
  await execute('git', ['commit', '-m', 'profile smoke fixture'], {
    cwd: repositoryRoot,
    windowsHide: true,
  })

  const controlTarball = process.env.DSH_CONTROL_PLANE_PACKED_ARTIFACT === undefined
    ? await packControlPlane()
    : resolve(process.env.DSH_CONTROL_PLANE_PACKED_ARTIFACT)
  await access(controlTarball)
  await runHarness(['plugin', '--profile', 'web', 'add', controlTarball])

  const dump = await runHarness(['--profile', 'web', '--dump-config'])
  assert.match(dump.stdout, /# == dsh-engineering-control-plane/u)
  assert.match(dump.stdout, /name: dsh-engineering-control-plane\/tools/u)
  assert.match(dump.stdout, /providerId: dsh\/security-assurance/u)
  assert.match(dump.stdout, /providerVersion: 0\.1\.0-rc\.18/u)

  const webOutput = await bootAndProbeWeb()
  let doctorStdout = ''
  try {
    const doctor = await execute(process.execPath, [
      join(projectRoot, 'lib', 'bin.js'),
      'doctor',
      '--dsh-home',
      dshHome,
    ], {
      cwd: repositoryRoot,
      env: commandEnvironment,
      windowsHide: true,
      timeout: 60_000,
      maxBuffer: 16 * 1024 * 1024,
    })
    doctorStdout = doctor.stdout
  } catch (error) {
    const stdout = error && typeof error === 'object' && 'stdout' in error ? String(error.stdout) : ''
    throw new Error(`Control Plane doctor failed after Web boot.\nDoctor: ${stdout}\nWeb output:\n${webOutput.slice(-16_000)}`, { cause: error })
  }
  const doctorReport = JSON.parse(doctorStdout)
  assert.equal(doctorReport.ok, true, `Control Plane doctor reported issues after Web boot: ${doctorStdout}\nWeb output:\n${webOutput.slice(-16_000)}`)
  process.stdout.write('Latest Harness profile smoke passed: packed Control Plane installed, READY verified, and Web responded.\n')
} finally {
  await rm(temporaryRoot, { recursive: true, force: true })
}
