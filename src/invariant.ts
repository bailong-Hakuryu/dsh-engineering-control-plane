import type { Context } from '@deepseek-ai/cordis'
import type {} from './index.js'

const PACKAGE_NAME = 'dsh-engineering-control-plane'

interface LegacyInvariantRegistryLike {
  register(
    packageName: string,
    installer: ((ctx: Context, fail: (reason: string) => void) => Promise<void> | void) & { readonly inject?: readonly string[] },
  ): () => void
}

export const name = 'engineering-control-plane-invariant'
/**
 * Harness 0.2.1+ removed `@deepseek-ai/dsh-invariants`. Keep this companion
 * optional and side-effect-safe across both 0.1.x/0.2.0 and 0.2.1+/0.2.2+
 * without blocking ADR 0042 Read-Only Safe Mode startup.
 */
export const inject: readonly string[] = []

const install = Object.assign(async (ctx: Context, fail: (reason: string) => void) => {
  try {
    const kind = await ctx.engineeringControlPlane.runtimeStateKind()
    if (kind === 'READ_ONLY_SAFE') return
    await ctx.engineeringControlPlane.whenReady()
  } catch (error) {
    const code = error instanceof Error ? Reflect.get(error, 'code') : undefined
    if (code === 'CONTROL_PLANE_UNAVAILABLE') return
    fail(`service readiness failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}, { inject: ['engineeringControlPlane'] as const })

/** Register into legacy `ctx.invariants` only when mounted on Harness <= 0.2.0. */
export const apply = (ctx: Context): Promise<() => void> => {
  const invariants = ctx.get('invariants') as LegacyInvariantRegistryLike | undefined
  if (typeof invariants?.register === 'function') {
    return Promise.resolve(invariants.register(PACKAGE_NAME, install))
  }
  return Promise.resolve(() => {})
}
