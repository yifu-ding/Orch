import type { PreloadApi } from '../../../../../preload/api-types'
import { getBrowserPlatform } from '../web-storage'

function isOrchWebManagedCli(): boolean {
  if (typeof window === 'undefined') return false
  const w = window as { __ORCH_WEB_SHELL__?: boolean; __ORCA_WEB_CLIENT__?: boolean }
  return Boolean(w.__ORCH_WEB_SHELL__ || w.__ORCA_WEB_CLIENT__)
}

export function createCliApi(): NonNullable<Partial<PreloadApi>['cli']> {
  const buildStatus = () => {
    const platform = getBrowserPlatform()
    const commandName = platform === 'linux' ? 'orca-ide' : 'orca'
    if (isOrchWebManagedCli()) {
      return {
        kind: 'none' as const,
        ready: true,
        platform,
        commandName,
        commandPath: '/usr/local/bin/orch',
        pathDirectory: '/usr/local/bin',
        pathConfigured: true,
        launcherPath: '/usr/local/bin/orch',
        installMethod: 'managed' as unknown as null,
        supported: false,
        state: 'installed' as const,
        currentTarget: 'orch-backend',
        unsupportedReason: null,
        detail: 'All agent CLIs are managed directly by the Orch backend.'
      }
    }
    return {
      kind: 'none' as const,
      platform,
      commandName,
      commandPath: null,
      pathDirectory: null,
      pathConfigured: false,
      launcherPath: null,
      installMethod: null,
      supported: false,
      state: 'unsupported' as const,
      currentTarget: null,
      unsupportedReason: 'launch_mode_unavailable' as const,
      detail: 'CLI registration is managed on the Orca server, not in the web browser.'
    }
  }
  return {
    getInstallStatus: () => Promise.resolve(buildStatus() as never),
    install: () => Promise.resolve(buildStatus() as never),
    remove: () => Promise.resolve(buildStatus() as never),
    getWslInstallStatus: (_args?: { distro?: string | null }) =>
      Promise.resolve(buildStatus() as never),
    installWsl: (_args?: { distro?: string | null }) => Promise.resolve(buildStatus() as never),
    removeWsl: (_args?: { distro?: string | null }) => Promise.resolve(buildStatus() as never)
  } as NonNullable<Partial<PreloadApi>['cli']>
}
