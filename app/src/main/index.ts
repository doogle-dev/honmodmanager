import { app, BrowserWindow, ipcMain, dialog, nativeImage, shell } from 'electron'
import appIconPath from '../../resources/icon.png?asset'
import chatTranslationScreenshotPath from '../../resources/chat_translation_screenshot.png?asset'
import taskbarAlertIconPath from '../../resources/taskbar_alert.png?asset'
import { autoUpdater, CancellationToken } from 'electron-updater'
import { join, resolve, basename } from 'path'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync, copyFileSync, statSync } from 'fs'
import {
  locateJuvioRoot,
  detectJuvioRoot,
  setJuvioRootOverride,
  normalizeChosenJuvioRoot,
  baseArchivePath,
  modsOverlayArchivePath,
  launchGame,
  whenGameFullyExits,
  isGameProcessRunning
} from './juvioLauncher'
import { applyHonmods, readHonmodMetadata, readHonmodIconDataUrl } from './honmodApplier'
import type { HonmodMetadata } from './honmodApplier'
import {
  chatRelayLuaEdits,
  CHAT_RELAY_CONSOLE_COMMAND,
  registerChatTranslationHandlers,
  startThaiChatTranslation,
  stopThaiChatTranslation,
  isThaiChatTranslationActive,
  chatTranslationHealth,
  onTranslationHealthChanged
} from './thaiChatTranslation'
import { chatTranslationStandaloneEdits, chatTranslationStandaloneFiles } from './chatTranslationStandalone'
import {
  createSystemTray,
  setSystemTrayLanguage,
  announceWindowHiddenToTray,
  destroySystemTray
} from './systemTray'
import { copyVanillaSettingsToModdedProfile } from './profileSettings'
import { updateSelfUpdatingHonmods } from './honmodSelfUpdate'
import { fetchCatalog, resolveCatalogUrl, installCatalogMod } from './catalogClient'
import { logLine, logsDirectory, translationLogPath } from './managerLogger'
import { startLogTail, stopLogTail } from './logTail'
import { spawnManagerHelper } from './managerHelper'
import type { LogName } from './logTail'
import type { Catalog } from './catalogClient'
import type { TranslationHealth } from './thaiChatTranslation'

if (!app.isPackaged) {
  app.setPath('userData', join(app.getPath('appData'), 'hon-reborn-mod-manager-development'))
}

// The interface is flat panels and text, so software rendering looks the same and avoids a GPU
// process that otherwise holds well over a hundred megabytes.
app.disableHardwareAcceleration()

const VIRTUAL_TRANSLATION_FILE_NAME = 'ChatTranslation.feature'
const DEVELOPMENT_CATALOG_URL = 'http://localhost:8787'
const PUBLIC_CATALOG_URLS = [
  'https://doogle-dev.github.io/honmodmanager/server/catalog',
  'https://raw.githubusercontent.com/doogle-dev/honmodmanager/main/server/catalog',
  'https://cdn.jsdelivr.net/gh/doogle-dev/honmodmanager@main/server/catalog'
]

function honmodLibraryDirectory(): string {
  const directory = app.isPackaged
    ? join(app.getPath('userData'), 'honmods')
    : resolve(__dirname, '../../dev-library')
  mkdirSync(directory, { recursive: true })
  return directory
}

function catalogBaseUrls(): string[] {
  if (process.env.HON_CATALOG_URL) {
    return [process.env.HON_CATALOG_URL]
  }
  return app.isPackaged ? PUBLIC_CATALOG_URLS : [DEVELOPMENT_CATALOG_URL]
}

let activeCatalogBaseUrl = ''

function catalogBaseUrl(): string {
  return activeCatalogBaseUrl || catalogBaseUrls()[0]
}

function catalogCachePath(): string {
  return join(app.getPath('userData'), 'catalog-cache.json')
}

let lastSavedCatalogJson = ''

function rememberCatalog(fetched: { catalog: Catalog; baseUrl: string }): void {
  activeCatalogBaseUrl = fetched.baseUrl
  // The catalog is fetched every time the window gains focus and rarely changes, so it is only written when it does.
  const catalogJson = JSON.stringify(fetched)
  if (catalogJson === lastSavedCatalogJson) {
    return
  }
  try {
    writeFileSync(catalogCachePath(), catalogJson)
    lastSavedCatalogJson = catalogJson
  } catch (error) {
    logLine('app', 'could not save the catalog cache: ' + String(error))
  }
}

function recallCatalog(): { catalog: Catalog; baseUrl: string } | null {
  try {
    const cached = JSON.parse(readFileSync(catalogCachePath(), 'utf8')) as { catalog: Catalog; baseUrl: string }
    if (cached && cached.catalog && Array.isArray(cached.catalog.mods) && cached.baseUrl) {
      return cached
    }
  } catch {
    return null
  }
  return null
}

async function loadCatalogWithFallback(): Promise<{ catalog: Catalog | null; catalogError: string; catalogFromCache: boolean }> {
  try {
    const fetched = await fetchCatalog(catalogBaseUrls())
    rememberCatalog(fetched)
    return { catalog: fetched.catalog, catalogError: '', catalogFromCache: false }
  } catch (error) {
    const catalogError = error instanceof Error ? error.message : String(error)
    logLine('error', 'catalog unavailable on every host: ' + catalogError)
    const cached = recallCatalog()
    if (cached) {
      activeCatalogBaseUrl = cached.baseUrl
      logLine('app', 'showing the cached catalog from ' + cached.baseUrl)
      return { catalog: cached.catalog, catalogError, catalogFromCache: true }
    }
    return { catalog: null, catalogError, catalogFromCache: false }
  }
}

const DEV_UPDATE_CHANNEL = 'dev'

function isDevChannelBuild(): boolean {
  return app.getName().endsWith('-dev')
}

function focusGameWindowWhenReady(): void {
  spawnManagerHelper('focus-game', { stdio: 'ignore', windowsHide: true })
    .then((child) => {
      child.on('error', (error) => logLine('launch', 'the game focus helper failed: ' + String(error)))
      child.unref()
    })
    .catch((error) => logLine('launch', 'could not start the game focus helper: ' + String(error)))
}

function parseVersionParts(versionText: string): number[] {
  return versionText.split(/[.,]/).map((part) => {
    const digits = part.replace(/\D/g, '')
    return digits ? parseInt(digits, 10) : 0
  })
}

function isNewerVersion(candidate: string, current: string): boolean {
  const candidateParts = parseVersionParts(candidate)
  const currentParts = parseVersionParts(current)
  const partCount = Math.max(candidateParts.length, currentParts.length)
  for (let index = 0; index < partCount; index++) {
    const candidateValue = candidateParts[index] ?? 0
    const currentValue = currentParts[index] ?? 0
    if (candidateValue !== currentValue) {
      return candidateValue > currentValue
    }
  }
  return false
}

function enabledStateFilePath(): string {
  return join(app.getPath('userData'), 'enabled-mods.json')
}

function chatTranslationSettingsPath(): string {
  return join(app.getPath('userData'), 'chat-translation.json')
}

type ChatTranslationSettings = {
  enabled: boolean
  targetLanguage: 'en' | 'th'
  useStandaloneHooks: boolean
}

// The health check asks for these every few seconds, so the file is read once and kept in step on save.
let chatTranslationSettingsCache: ChatTranslationSettings | null = null

function loadChatTranslationSettings(): ChatTranslationSettings {
  if (chatTranslationSettingsCache) {
    return chatTranslationSettingsCache
  }
  try {
    const stored = JSON.parse(readFileSync(chatTranslationSettingsPath(), 'utf8'))
    chatTranslationSettingsCache = {
      enabled: stored.enabled === true,
      targetLanguage: stored.targetLanguage === 'th' ? 'th' : 'en',
      useStandaloneHooks: stored.useStandaloneHooks === true
    }
  } catch {
    chatTranslationSettingsCache = { enabled: false, targetLanguage: 'en', useStandaloneHooks: false }
  }
  return chatTranslationSettingsCache
}

function loadChatTranslationEnabled(): boolean {
  return loadChatTranslationSettings().enabled
}

function saveChatTranslationSettings(enabled: boolean, targetLanguage: 'en' | 'th'): void {
  const useStandaloneHooks = loadChatTranslationSettings().useStandaloneHooks
  writeFileSync(
    chatTranslationSettingsPath(),
    JSON.stringify({ enabled, targetLanguage, useStandaloneHooks }, null, 2)
  )
  chatTranslationSettingsCache = { enabled, targetLanguage, useStandaloneHooks }
}

function saveChatTranslationEnabled(enabled: boolean): void {
  saveChatTranslationSettings(enabled, loadChatTranslationSettings().targetLanguage)
}

function windowBehaviourSettingsPath(): string {
  return join(app.getPath('userData'), 'window-behaviour.json')
}

function loadCloseToTray(): boolean {
  try {
    const stored = JSON.parse(readFileSync(windowBehaviourSettingsPath(), 'utf8'))
    return stored.closeToTray !== false
  } catch {
    return true
  }
}

function saveCloseToTray(closeToTray: boolean): void {
  writeFileSync(windowBehaviourSettingsPath(), JSON.stringify({ closeToTray }, null, 2))
}

function gameFolderSettingsPath(): string {
  return join(app.getPath('userData'), 'game-folder.json')
}

function loadChosenGameFolder(): string | null {
  try {
    const stored = JSON.parse(readFileSync(gameFolderSettingsPath(), 'utf8'))
    return typeof stored.juvioRoot === 'string' && stored.juvioRoot ? stored.juvioRoot : null
  } catch {
    return null
  }
}

function saveChosenGameFolder(juvioRoot: string | null): void {
  if (juvioRoot) {
    writeFileSync(gameFolderSettingsPath(), JSON.stringify({ juvioRoot }, null, 2))
  } else if (existsSync(gameFolderSettingsPath())) {
    rmSync(gameFolderSettingsPath())
  }
  setJuvioRootOverride(juvioRoot)
}

function gameFolderInfo(): { path: string | null; isCustom: boolean } {
  return { path: detectJuvioRoot(), isCustom: loadChosenGameFolder() !== null }
}

function loadEnabledFileNames(): string[] {
  try {
    const stored = JSON.parse(readFileSync(enabledStateFilePath(), 'utf8'))
    return Array.isArray(stored.enabled) ? stored.enabled : []
  } catch {
    return []
  }
}

function saveEnabledFileNames(enabledFileNames: string[]): void {
  writeFileSync(enabledStateFilePath(), JSON.stringify({ enabled: enabledFileNames }, null, 2))
}

type HonmodDetails = { metadata: HonmodMetadata; iconDataUrl: string | null }

const honmodDetailsCache = new Map<string, { modifiedTime: number; size: number; details: HonmodDetails }>()

// The library is listed every time the window gains focus, so a honmod is only opened again after it changes on disk.
function readHonmodDetails(honmodPath: string): HonmodDetails {
  const fileStats = statSync(honmodPath)
  const cached = honmodDetailsCache.get(honmodPath)
  if (cached && cached.modifiedTime === fileStats.mtimeMs && cached.size === fileStats.size) {
    return cached.details
  }
  const details: HonmodDetails = {
    metadata: readHonmodMetadata(honmodPath),
    iconDataUrl: readHonmodIconDataUrl(honmodPath)
  }
  honmodDetailsCache.set(honmodPath, { modifiedTime: fileStats.mtimeMs, size: fileStats.size, details })
  return details
}

let chatTranslationScreenshotDataUrl: string | null | undefined = undefined

function chatTranslationScreenshot(): string | null {
  if (chatTranslationScreenshotDataUrl === undefined) {
    chatTranslationScreenshotDataUrl = existsSync(chatTranslationScreenshotPath)
      ? 'data:image/png;base64,' + readFileSync(chatTranslationScreenshotPath).toString('base64')
      : null
  }
  return chatTranslationScreenshotDataUrl
}

function listHonmodPaths(): string[] {
  const directory = honmodLibraryDirectory()
  return readdirSync(directory)
    .filter((entryName) => entryName.toLowerCase().endsWith('.honmod'))
    .sort()
    .map((entryName) => join(directory, entryName))
}

function performApplyEnabled(): { fileCount: number; skippedMods: string[] } {
  logLine('apply', 'applying enabled mods')
  const enabledFileNames = loadEnabledFileNames()
  const juvioRoot = locateJuvioRoot()
  const overlayPath = modsOverlayArchivePath(juvioRoot)
  const enabledPaths = listHonmodPaths().filter((honmodPath) => enabledFileNames.includes(basename(honmodPath)))
  const translationSettings = loadChatTranslationSettings()
  const useStandaloneHooks = translationSettings.useStandaloneHooks
  const extraEdits = translationSettings.enabled
    ? useStandaloneHooks
      ? chatTranslationStandaloneEdits
      : chatRelayLuaEdits
    : []
  const extraFiles = translationSettings.enabled && useStandaloneHooks ? chatTranslationStandaloneFiles : []
  logLine(
    'apply',
    'chat translation relay edits included: ' +
      (extraEdits.length > 0 ? 'yes' : 'no') +
      ', mode: ' +
      (useStandaloneHooks ? 'standalone hooks (test)' : 'inline injection')
  )
  if (enabledPaths.length === 0 && extraEdits.length === 0) {
    if (existsSync(overlayPath)) {
      rmSync(overlayPath)
    }
    return { fileCount: 0, skippedMods: [] }
  }
  const result = applyHonmods(enabledPaths, baseArchivePath(juvioRoot), overlayPath, extraEdits, extraFiles)
  logLine(
    'apply',
    'applied ' + result.fileCount + ' files from ' + enabledPaths.length + ' mods' +
      (result.skippedMods.length > 0 ? ', skipped: ' + result.skippedMods.join(', ') : '')
  )
  return { fileCount: result.fileCount, skippedMods: result.skippedMods }
}

function resumeTranslationSessionIfGameRunning(): void {
  const translationSettings = loadChatTranslationSettings()
  if (!translationSettings.enabled) {
    return
  }
  isGameProcessRunning((running) => {
    if (!running) {
      return
    }
    logLine('launch', 'game already running, resuming chat translation')
    startThaiChatTranslation(null, translationSettings.targetLanguage)
    const pollTimer = setInterval(() => {
      isGameProcessRunning((stillRunning) => {
        if (!stillRunning) {
          clearInterval(pollTimer)
          stopThaiChatTranslation()
        }
      })
    }, 4000)
  })
}

function performModdedLaunch(): ReturnType<typeof launchGame> {
  logLine('launch', 'modded launch requested, chat translation enabled: ' + String(loadChatTranslationSettings().enabled))
  const translationSettings = loadChatTranslationSettings()
  const gameProcess = launchGame(
    locateJuvioRoot(),
    true,
    translationSettings.enabled ? [CHAT_RELAY_CONSOLE_COMMAND] : []
  )
  if (translationSettings.enabled) {
    startThaiChatTranslation(gameProcess, translationSettings.targetLanguage)
  }
  whenGameFullyExits(gameProcess, () => {
    logLine('launch', 'game exited')
  })
  focusGameWindowWhenReady()
  return gameProcess
}

function performVanillaLaunch(): ReturnType<typeof launchGame> {
  logLine('launch', 'vanilla launch requested')
  const gameProcess = launchGame(locateJuvioRoot(), false)
  focusGameWindowWhenReady()
  return gameProcess
}

function registerInterProcessHandlers(): void {
  ipcMain.handle('mods:list', () => {
    const enabledFileNames = loadEnabledFileNames()
    return listHonmodPaths().map((honmodPath) => {
      const { metadata, iconDataUrl } = readHonmodDetails(honmodPath)
      return {
        fileName: metadata.fileName,
        name: metadata.name,
        version: metadata.version,
        author: metadata.author,
        description: metadata.description,
        iconDataUrl,
        enabled: enabledFileNames.includes(metadata.fileName)
      }
    })
  })

  ipcMain.handle('mods:setEnabled', (_event, fileName: string, enabled: boolean) => {
    if (fileName === VIRTUAL_TRANSLATION_FILE_NAME) {
      saveChatTranslationEnabled(enabled === true)
      if (!enabled) {
        stopThaiChatTranslation()
      }
      broadcastTranslationHealth()
      return true
    }
    const enabledFileNames = new Set(loadEnabledFileNames())
    if (enabled) {
      enabledFileNames.add(fileName)
    } else {
      enabledFileNames.delete(fileName)
    }
    saveEnabledFileNames([...enabledFileNames])
    return true
  })

  ipcMain.handle('mods:apply', async () => {
    await updateSelfUpdatingHonmods(listHonmodPaths(), isNewerVersion)
    return performApplyEnabled()
  })

  ipcMain.handle('mods:unapply', () => {
    const juvioRoot = locateJuvioRoot()
    const overlayPath = modsOverlayArchivePath(juvioRoot)
    if (existsSync(overlayPath)) {
      rmSync(overlayPath)
    }
    saveEnabledFileNames([])
    return true
  })

  ipcMain.handle('game:launchModded', () => {
    performModdedLaunch()
    return true
  })

  ipcMain.handle('game:launchVanilla', () => {
    performVanillaLaunch()
    return true
  })

  ipcMain.handle('shortcuts:create', () => {
    const desktopDirectory = app.getPath('desktop')
    const juvioRoot = locateJuvioRoot()
    const iconPath = join(juvioRoot, 'heroes of newerth', 'game.ico')
    const shortcutIcon = existsSync(iconPath) ? iconPath : process.execPath
    const launchArguments = (flag: string): string =>
      app.isPackaged ? flag : '"' + app.getAppPath() + '" ' + flag
    const vanillaCreated = shell.writeShortcutLink(join(desktopDirectory, 'Heroes of Newerth.lnk'), {
      target: process.execPath,
      args: launchArguments('--launch-vanilla'),
      icon: shortcutIcon,
      iconIndex: 0,
      description: 'Launch Heroes of Newerth'
    })
    const moddedCreated = shell.writeShortcutLink(join(desktopDirectory, 'Heroes of Newerth Modded.lnk'), {
      target: process.execPath,
      args: launchArguments('--launch-modded'),
      icon: shortcutIcon,
      iconIndex: 0,
      description: 'Launch Heroes of Newerth with mods'
    })
    return { vanillaCreated, moddedCreated }
  })

  ipcMain.handle('chatTranslation:getEnabled', () => loadChatTranslationEnabled())

  ipcMain.handle('chatTranslation:setLanguage', (_event, language: string) => {
    const settings = loadChatTranslationSettings()
    saveChatTranslationSettings(settings.enabled, language === 'th' ? 'th' : 'en')
    setSystemTrayLanguage(language === 'th' ? 'th' : 'en')
    return true
  })

  ipcMain.handle('chatTranslation:setEnabled', (_event, enabled: boolean) => {
    saveChatTranslationEnabled(enabled === true)
    if (!enabled) {
      stopThaiChatTranslation()
    }
    broadcastTranslationHealth()
    return true
  })

  ipcMain.handle('catalog:list', async () => {
    const enabledFileNames = loadEnabledFileNames()
    const installedDetails = new Map<string, HonmodDetails>()
    for (const honmodPath of listHonmodPaths()) {
      const details = readHonmodDetails(honmodPath)
      installedDetails.set(details.metadata.fileName, details)
    }

    const { catalog, catalogError, catalogFromCache } = await loadCatalogWithFallback()

    const rows = []
    const seenFileNames = new Set<string>()

    if (catalog) {
      for (const entry of catalog.mods) {
        seenFileNames.add(entry.fileName)
        const installedEntry = installedDetails.get(entry.fileName)
        const installed = installedEntry?.metadata
        rows.push({
          fileName: entry.fileName,
          name: entry.name,
          version: installed ? installed.version : entry.version,
          author: entry.author,
          description: entry.description,
          category: entry.category,
          abilityKey: installed ? installed.abilityKey : (entry.abilityKey ?? ''),
          icon: installedEntry?.iconDataUrl ?? resolveCatalogUrl(catalogBaseUrl(), entry.icon),
          screenshot: entry.screenshot ? resolveCatalogUrl(catalogBaseUrl(), entry.screenshot) : null,
          installed: installed !== undefined,
          enabled: enabledFileNames.includes(entry.fileName),
          updateAvailable: installed !== undefined && isNewerVersion(entry.version, installed.version)
        })
      }
    }

    for (const [fileName, { metadata, iconDataUrl }] of installedDetails) {
      if (seenFileNames.has(fileName)) {
        continue
      }
      rows.push({
        fileName,
        name: metadata.name,
        version: metadata.version,
        author: metadata.author,
        description: metadata.description,
        category: metadata.category,
        abilityKey: metadata.abilityKey,
        icon: iconDataUrl,
        screenshot: null,
        installed: true,
        enabled: enabledFileNames.includes(fileName),
        updateAvailable: false
      })
    }

    const translationSettings = loadChatTranslationSettings()
    rows.unshift({
      fileName: VIRTUAL_TRANSLATION_FILE_NAME,
      name: 'Chat Translation',
      version: app.getVersion(),
      author: 'Doogle',
      description:
        '**Needs the mod manager running while you play. Launch the game from the manager or the modded desktop shortcut.**\n\nTranslates chat between Thai and English inside the game chat while you play, marked with a [T] tag.\n\nThe direction follows the manager language: with the manager in English, Thai chat becomes English; with the manager in Thai, English chat becomes Thai.\n\nTo send a message in the other language, type it in the game chat as usual and press Ctrl+Enter instead of Enter. It goes to the chat you typed it in, whether that is team or all chat, a channel such as Global, or a private message. Whispers work too: type /w name message (or /r message to reply) and press Ctrl+Enter, and only the message is translated. The chat closes straight away and the translated message follows a moment later. Plain Enter still sends exactly what you typed.',
      category: 'Utility',
      abilityKey: '',
      icon: null,
      screenshot: chatTranslationScreenshot(),
      installed: translationSettings.enabled,
      enabled: translationSettings.enabled,
      updateAvailable: false
    })

    return { mods: rows, catalogError, catalogFromCache }
  })

  ipcMain.handle('catalog:install', async (_event, fileName: string) => {
    if (fileName === VIRTUAL_TRANSLATION_FILE_NAME) {
      saveChatTranslationEnabled(true)
      return true
    }
    const fetched = await fetchCatalog(catalogBaseUrls())
    rememberCatalog(fetched)
    const catalog = fetched.catalog
    const entry = catalog.mods.find((mod) => mod.fileName === fileName)
    if (!entry) {
      throw new Error('The mod was not found in the catalog: ' + fileName)
    }
    await installCatalogMod(catalogBaseUrl(), entry, honmodLibraryDirectory())
    if (loadEnabledFileNames().includes(fileName)) {
      logLine('apply', 'auto applying after update of enabled mod ' + fileName)
      performApplyEnabled()
    }
    return true
  })

  ipcMain.handle('mods:uninstall', (_event, fileName: string) => {
    if (fileName === VIRTUAL_TRANSLATION_FILE_NAME) {
      saveChatTranslationEnabled(false)
      stopThaiChatTranslation()
      return true
    }
    const honmodPath = join(honmodLibraryDirectory(), basename(fileName))
    if (existsSync(honmodPath)) {
      rmSync(honmodPath)
    }
    saveEnabledFileNames(loadEnabledFileNames().filter((enabledFileName) => enabledFileName !== fileName))
    return true
  })

  ipcMain.handle('mods:addCustom', async () => {
    const selection = await dialog.showOpenDialog({
      title: 'Add honmod files',
      filters: [{ name: 'Honmod', extensions: ['honmod'] }],
      properties: ['openFile', 'multiSelections']
    })
    if (selection.canceled) {
      return { added: 0 }
    }
    const libraryDirectory = honmodLibraryDirectory()
    let addedCount = 0
    for (const selectedPath of selection.filePaths) {
      copyFileSync(selectedPath, join(libraryDirectory, basename(selectedPath)))
      addedCount += 1
    }
    return { added: addedCount }
  })

  ipcMain.handle('gameFolder:get', () => gameFolderInfo())

  ipcMain.handle('gameFolder:choose', async () => {
    const selection = await dialog.showOpenDialog({
      title: 'Choose the Heroes of Newerth (Juvio) install folder',
      properties: ['openDirectory']
    })
    if (selection.canceled || selection.filePaths.length === 0) {
      return { ...gameFolderInfo(), chosen: false, invalid: false }
    }
    const juvioRoot = normalizeChosenJuvioRoot(selection.filePaths[0])
    if (!juvioRoot) {
      logLine('app', 'chosen game folder has no bin\\juvio.exe: ' + selection.filePaths[0])
      return { ...gameFolderInfo(), chosen: false, invalid: true }
    }
    saveChosenGameFolder(juvioRoot)
    logLine('app', 'game folder set manually to ' + juvioRoot)
    return { ...gameFolderInfo(), chosen: true, invalid: false }
  })

  ipcMain.handle('gameFolder:reset', () => {
    saveChosenGameFolder(null)
    logLine('app', 'game folder reset to automatic detection')
    return gameFolderInfo()
  })

  ipcMain.handle('profileSettings:copy', async () => {
    // The game rewrites its settings files while running and again on exit, which would undo the copy.
    const gameRunning = await new Promise<boolean>((resolveRunning) => isGameProcessRunning(resolveRunning))
    if (gameRunning) {
      return { status: 'gameRunning' }
    }
    const copiedEntryNames = copyVanillaSettingsToModdedProfile()
    if (!copiedEntryNames) {
      logLine('app', 'profile settings copy found no normal game profile')
      return { status: 'notFound' }
    }
    logLine('app', 'copied profile settings to the modded profile: ' + copiedEntryNames.join(', '))
    return { status: 'copied' }
  })

  ipcMain.handle('logs:open', () => {
    shell.openPath(logsDirectory())
    return true
  })

  ipcMain.handle('logs:openTranslation', () => {
    const translationLog = translationLogPath()
    if (!existsSync(translationLog)) {
      writeFileSync(translationLog, '')
    }
    shell.openPath(translationLog)
    return true
  })

  ipcMain.handle('logs:tailStart', (event, logName: string) => {
    const requested: LogName = logName === 'manager' ? 'manager' : 'translation'
    return startLogTail(event.sender, requested)
  })

  ipcMain.handle('logs:tailStop', (event) => {
    stopLogTail(event.sender)
    return true
  })

  ipcMain.handle('chatTranslation:health', () => currentTranslationHealth())

  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    catalogUrl: catalogBaseUrl(),
    libraryPath: honmodLibraryDirectory(),
    isDevBuild: isDevChannelBuild(),
    downloadedUpdateVersion
  }))

  ipcMain.handle('windowBehaviour:getCloseToTray', () => loadCloseToTray())

  ipcMain.handle('windowBehaviour:setCloseToTray', (_event, closeToTray: boolean) => {
    saveCloseToTray(closeToTray === true)
    return loadCloseToTray()
  })

  ipcMain.handle('updater:install', () => {
    autoUpdater.quitAndInstall()
  })

  ipcMain.handle('updater:check', () => performUpdateCheck())

  ipcMain.handle('updater:cancel', () => {
    activeDownloadCancellationToken?.cancel()
    activeDownloadCancellationToken = null
  })
}

let mainWindowReference: BrowserWindow | null = null
let isQuittingApplication: boolean = false
let activeDownloadCancellationToken: CancellationToken | null = null
let downloadedUpdateVersion = ''

const HEALTH_BROADCAST_INTERVAL_MILLISECONDS = 3000

let lastBroadcastHealthSignature = ''
let taskbarAlertShowing = false

function currentTranslationHealth(): TranslationHealth {
  return chatTranslationHealth(loadChatTranslationEnabled())
}

// A red badge on the taskbar icon plus one flash is enough to notice translation broke mid game
// without the manager stealing focus away from the match.
function applyTaskbarAlert(shouldAlert: boolean): void {
  if (process.platform !== 'win32') {
    return
  }
  const window = mainWindowReference
  if (!window || window.isDestroyed() || shouldAlert === taskbarAlertShowing) {
    return
  }
  taskbarAlertShowing = shouldAlert
  if (shouldAlert) {
    window.setOverlayIcon(nativeImage.createFromPath(taskbarAlertIconPath), 'Chat translation is failing')
    if (!window.isFocused()) {
      window.flashFrame(true)
    }
    logLine('translation', 'chat translation went unhealthy, flagging the taskbar')
    return
  }
  window.flashFrame(false)
  window.setOverlayIcon(null, '')
  logLine('translation', 'chat translation recovered, clearing the taskbar flag')
}

function broadcastTranslationHealth(alwaysSend: boolean = false): void {
  const health = currentTranslationHealth()
  const signature = [
    health.status,
    health.detailKey,
    JSON.stringify(health.detailParams),
    health.translatedCount,
    health.failedCount
  ].join('|')
  if (!alwaysSend && signature === lastBroadcastHealthSignature) {
    return
  }
  lastBroadcastHealthSignature = signature
  mainWindowReference?.webContents.send('chatTranslation:health', health)
  applyTaskbarAlert(health.status === 'failing')
}

function startTranslationHealthWatch(): void {
  onTranslationHealthChanged(() => broadcastTranslationHealth())
  // Some transitions are pure time, a provider cooldown expiring or the relay staying silent,
  // so a slow tick covers what the event hooks cannot see.
  setInterval(() => broadcastTranslationHealth(), HEALTH_BROADCAST_INTERVAL_MILLISECONDS)
}

const UPDATE_CHECK_INTERVAL_MILLISECONDS = 60 * 60 * 1000

async function performUpdateCheck(): Promise<{ status: string; version?: string; message?: string }> {
  if (!app.isPackaged) {
    return { status: 'unavailable' }
  }
  if (downloadedUpdateVersion) {
    return { status: 'downloading', version: downloadedUpdateVersion }
  }
  try {
    const checkResult = await autoUpdater.checkForUpdates()
    const latestVersion = checkResult?.updateInfo?.version ?? ''
    if (latestVersion && isNewerVersion(latestVersion, app.getVersion())) {
      if (!activeDownloadCancellationToken) {
        activeDownloadCancellationToken = new CancellationToken()
        autoUpdater.downloadUpdate(activeDownloadCancellationToken).catch((error) => {
          if (!activeDownloadCancellationToken?.cancelled) {
            mainWindowReference?.webContents.send('updater:error', String(error))
          }
        })
      }
      return { status: 'downloading', version: latestVersion }
    }
    return { status: 'current', version: app.getVersion() }
  } catch (error) {
    return { status: 'error', message: String(error) }
  }
}

function startPeriodicUpdateChecks(): void {
  if (!app.isPackaged) {
    return
  }
  setTimeout(() => {
    performUpdateCheck()
  }, 15000)
  setInterval(() => {
    if (!downloadedUpdateVersion && !activeDownloadCancellationToken) {
      performUpdateCheck()
    }
  }, UPDATE_CHECK_INTERVAL_MILLISECONDS)
}

function createMainWindow(): void {
  const mainWindow = new BrowserWindow({
    width: 1120,
    height: 720,
    minWidth: 900,
    minHeight: 600,
    maxWidth: 1280,
    show: false,
    backgroundColor: '#191a1b',
    icon: appIconPath,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true
    }
  })

  mainWindowReference = mainWindow

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
    taskbarAlertShowing = false
    broadcastTranslationHealth(true)
  })

  mainWindow.on('close', (event) => {
    // Closing rather than hiding frees the window's renderer memory while the game runs, and the tray recreates it on demand.
    if (!isQuittingApplication && loadCloseToTray()) {
      announceWindowHiddenToTray()
      return
    }
    if (!isThaiChatTranslationActive()) {
      return
    }
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      title: 'Chat translation is running',
      message: 'Closing the mod manager will stop chat translation.',
      detail:
        'Chat translation is not a normal honmod. The mod manager does the translating while you play. If you close it now, chat translation stops and Ctrl+Enter messages go out as typed after a few seconds until you launch the game from the manager again.',
      buttons: ['Keep Open', 'Close Anyway'],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    })
    if (choice === 0) {
      event.preventDefault()
    }
  })

  mainWindow.on('closed', () => {
    if (mainWindowReference === mainWindow) {
      mainWindowReference = null
    }
  })

  // Links open in the browser, and only web links, since other URL schemes can launch local programs.
  mainWindow.webContents.setWindowOpenHandler((details) => {
    if (/^https:\/\//i.test(details.url)) {
      shell.openExternal(details.url)
    }
    return { action: 'deny' }
  })

  // The window exposes the manager's controls to whatever page it shows, so it never leaves the bundled interface.
  mainWindow.webContents.on('will-navigate', (event) => {
    event.preventDefault()
  })

  const rendererDevServerUrl = process.env['ELECTRON_RENDERER_URL']
  if (rendererDevServerUrl) {
    mainWindow.loadURL(rendererDevServerUrl)
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function showMainWindow(): void {
  const window = mainWindowReference
  if (!window || window.isDestroyed()) {
    createMainWindow()
    return
  }
  if (window.isMinimized()) {
    window.restore()
  }
  window.show()
  window.focus()
}

function launchFlagFromArguments(argumentList: string[]): 'modded' | 'vanilla' | null {
  if (argumentList.includes('--launch-modded')) {
    return 'modded'
  }
  if (argumentList.includes('--launch-vanilla')) {
    return 'vanilla'
  }
  return null
}

async function runShortcutLaunch(launchFlag: 'modded' | 'vanilla', quitWhenGameExits: boolean): Promise<void> {
  try {
    if (launchFlag === 'modded') {
      await updateSelfUpdatingHonmods(listHonmodPaths(), isNewerVersion)
      performApplyEnabled()
      const gameProcess = performModdedLaunch()
      if (quitWhenGameExits) {
        whenGameFullyExits(gameProcess, () => {
          setTimeout(() => app.quit(), 3000)
        })
      }
    } else {
      const gameProcess = performVanillaLaunch()
      if (quitWhenGameExits) {
        whenGameFullyExits(gameProcess, () => {
          setTimeout(() => app.quit(), 3000)
        })
      }
    }
  } catch (error) {
    logLine('error', 'launch failed: ' + String(error))
    if (quitWhenGameExits) {
      app.quit()
    }
  }
}

const startupLaunchFlag = launchFlagFromArguments(process.argv)

const hasSingleInstanceLock = app.requestSingleInstanceLock()
if (!hasSingleInstanceLock) {
  app.quit()
}

app.on('second-instance', (_event, argumentList) => {
  const secondInstanceFlag = launchFlagFromArguments(argumentList)
  if (secondInstanceFlag) {
    runShortcutLaunch(secondInstanceFlag, false)
    return
  }
  showMainWindow()
})

app.whenReady().then(() => {
  logLine('app', 'manager started, version ' + app.getVersion() + (app.isPackaged ? ' packaged' : ' dev'))
  process.on('uncaughtException', (error) => logLine('error', 'uncaught exception: ' + String(error)))
  process.on('unhandledRejection', (reason) => logLine('error', 'unhandled rejection: ' + String(reason)))
  setJuvioRootOverride(loadChosenGameFolder())
  logLine('app', 'game folder: ' + (detectJuvioRoot() ?? 'not found'))
  registerInterProcessHandlers()
  registerChatTranslationHandlers()
  if (startupLaunchFlag) {
    runShortcutLaunch(startupLaunchFlag, true)
    return
  }
  createMainWindow()
  createSystemTray(appIconPath, loadChatTranslationSettings().targetLanguage, {
    showWindow: () => showMainWindow(),
    launchModded: () => runShortcutLaunch('modded', false),
    launchVanilla: () => runShortcutLaunch('vanilla', false),
    quit: () => app.quit()
  })
  startTranslationHealthWatch()
  resumeTranslationSessionIfGameRunning()

  if (app.isPackaged) {
    if (isDevChannelBuild()) {
      autoUpdater.channel = DEV_UPDATE_CHANNEL
      autoUpdater.allowPrerelease = true
      logLine('app', 'dev build, following the ' + DEV_UPDATE_CHANNEL + ' update channel')
    }
    autoUpdater.autoDownload = false
    autoUpdater.on('download-progress', (progress) => {
      mainWindowReference?.webContents.send('updater:progress', {
        percent: Math.round(progress.percent),
        transferred: progress.transferred,
        total: progress.total,
        bytesPerSecond: progress.bytesPerSecond
      })
    })
    autoUpdater.on('update-downloaded', (updateInfo) => {
      activeDownloadCancellationToken = null
      downloadedUpdateVersion = updateInfo.version
      mainWindowReference?.webContents.send('updater:downloaded', updateInfo.version)
    })
    autoUpdater.on('update-cancelled', () => {
      activeDownloadCancellationToken = null
      mainWindowReference?.webContents.send('updater:cancelled')
    })
    autoUpdater.on('error', (updateError) => {
      mainWindowReference?.webContents.send('updater:error', String(updateError))
    })
    startPeriodicUpdateChecks()
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow()
    }
  })
})

app.on('before-quit', () => {
  isQuittingApplication = true
})

app.on('will-quit', () => {
  stopThaiChatTranslation()
  destroySystemTray()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && (isQuittingApplication || !loadCloseToTray())) {
    app.quit()
  }
})
