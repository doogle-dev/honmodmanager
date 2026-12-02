import { renameSync, rmSync, writeFileSync } from 'fs'
import { basename } from 'path'
import { readHonmodMetadata } from './honmodApplier'
import { logLine } from './managerLogger'

// Updates are checked right before the game launches, so an unreachable host must not hold the launch up for long.
const SELF_UPDATE_TIMEOUT_MILLISECONDS = 8000

async function fetchUpdateResource(url: string, updateToken: string): Promise<Response> {
  const response = await fetch(url, {
    cache: 'no-store',
    headers: updateToken ? { Authorization: 'Bearer ' + updateToken } : {},
    signal: AbortSignal.timeout(SELF_UPDATE_TIMEOUT_MILLISECONDS)
  })
  if (!response.ok) {
    throw new Error('HTTP ' + response.status)
  }
  return response
}

async function updateHonmod(
  honmodPath: string,
  isNewerVersion: (candidate: string, current: string) => boolean
): Promise<void> {
  const metadata = readHonmodMetadata(honmodPath)
  if (!metadata.updateCheckUrl || !metadata.updateDownloadUrl) {
    return
  }
  const latestVersion = (await (await fetchUpdateResource(metadata.updateCheckUrl, metadata.updateToken)).text()).trim()
  if (!isNewerVersion(latestVersion, metadata.version)) {
    return
  }

  // The download is checked before it replaces the installed honmod, so a failed or stale download leaves the working copy in place.
  const downloadedBytes = Buffer.from(await (await fetchUpdateResource(metadata.updateDownloadUrl, metadata.updateToken)).arrayBuffer())
  const downloadPath = honmodPath + '.download'
  writeFileSync(downloadPath, downloadedBytes)
  try {
    const downloadedVersion = readHonmodMetadata(downloadPath).version
    if (!isNewerVersion(downloadedVersion, metadata.version)) {
      throw new Error('the download is version ' + downloadedVersion + ', not newer than ' + metadata.version)
    }
    renameSync(downloadPath, honmodPath)
    logLine('app', 'updated ' + metadata.fileName + ' from ' + metadata.version + ' to ' + downloadedVersion)
  } finally {
    rmSync(downloadPath, { force: true })
  }
}

// Honmods that name an update check link and a download link keep themselves up to date, as the original mod manager allowed.
// URLs are left out of the log because a private mod's links are not meant to be shared.
export async function updateSelfUpdatingHonmods(
  honmodPaths: string[],
  isNewerVersion: (candidate: string, current: string) => boolean
): Promise<void> {
  await Promise.all(
    honmodPaths.map(async (honmodPath) => {
      try {
        await updateHonmod(honmodPath, isNewerVersion)
      } catch (error) {
        logLine('error', 'update check failed for ' + basename(honmodPath) + ': ' + String(error))
      }
    })
  )
}
