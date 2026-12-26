// Ambient stubs for type-only Node/Electron imports referenced in shared/preload declaration files.
// Never bundled into the browser build.
declare const ORCA_BUILD_COMMIT: string
declare const ORCA_SIDEBAR_INPUTS: string

declare namespace NodeJS {
  interface Process {
    type?: string
  }
}

declare namespace Electron {
  export interface IpcRendererEvent {
    sender: unknown
  }
  export interface DidFailLoadEvent extends Event {
    errorCode: number
    errorDescription: string
    validatedURL: string
    isMainFrame: boolean
  }
  export interface DidStartNavigationEvent extends Event {
    url: string
    isInPlace: boolean
    isMainFrame: boolean
  }
  export interface DidRedirectNavigationEvent extends Event {
    url: string
    isInPlace: boolean
    isMainFrame: boolean
  }
  export interface LoadCommitEvent extends Event {
    url: string
    isMainFrame: boolean
  }
  export interface IpcMessageEvent extends Event {
    channel: string
    args: any[]
  }
  export interface PageTitleUpdatedEvent extends Event {
    title: string
    explicitSet: boolean
  }
  export interface WebviewTag extends HTMLElement {
    src: string
    partition: string
    preload: string
    httpreferrer: string
    useragent: string
    disablewebsecurity: boolean
    allowpopups: boolean
    webpreferences: string
    getURL(): string
    getTitle(): string
    isLoading(): boolean
    isLoadingMainFrame(): boolean
    isWaitingForResponse(): boolean
    stop(): void
    reload(): void
    reloadIgnoringCache(): void
    canGoBack(): boolean
    canGoForward(): boolean
    canGoToOffset(offset: number): boolean
    clearHistory(): void
    goBack(): void
    goForward(): void
    goToIndex(index: number): void
    goToOffset(offset: number): void
    isCrashed(): boolean
    setUserAgent(userAgent: string): void
    getUserAgent(): string
    insertCSS(css: string): Promise<string>
    removeInsertedCSS(key: string): Promise<void>
    executeJavaScript(code: string, userGesture?: boolean): Promise<any>
    openDevTools(): void
    closeDevTools(): void
    isDevToolsOpened(): boolean
    isDevToolsFocused(): boolean
    inspectElement(x: number, y: number): void
    setAudioMuted(muted: boolean): void
    isAudioMuted(): boolean
    isCurrentlyAudible(): boolean
    send(channel: string, ...args: any[]): Promise<void>
    sendInputEvent(event: any): Promise<void>
    setZoomFactor(factor: number): void
    getZoomFactor(): number
    setZoomLevel(level: number): void
    getZoomLevel(): number
    findInPage(text: string, options?: any): number
    stopFindInPage(action: 'clearSelection' | 'keepSelection' | 'activateSelection'): void
    downloadURL(url: string): void
    loadURL(url: string, options?: any): Promise<void>
    replaceMisspelling(text: string): Promise<void>
    getWebContentsId(): number
    capturePage(rect?: any): Promise<{ toDataURL(): string; toPNG(): Uint8Array; isEmpty(): boolean; getSize(): { width: number; height: number } }>
    addEventListener(type: string, listener: (event: any) => void, options?: boolean | AddEventListenerOptions): void
    removeEventListener(type: string, listener: (event: any) => void, options?: boolean | EventListenerOptions): void
  }
}

interface HTMLElementTagNameMap {
  webview: Electron.WebviewTag
}

declare module 'electron' {
  export type IpcRendererEvent = Electron.IpcRendererEvent
  export const ipcRenderer: {
    invoke: (...args: any[]) => Promise<any>
    send: (...args: any[]) => void
    sendSync: (...args: any[]) => any
    on: (...args: any[]) => any
    once: (...args: any[]) => any
    removeListener: (...args: any[]) => any
  }
  export const contextBridge: {
    exposeInMainWorld: (key: string, api: unknown) => void
  }
  export const webUtils: {
    getPathForFile: (file: File) => string
  }
  export const webFrame: {
    getZoomLevel: () => number
    setZoomLevel: (level: number) => void
  }
}

declare module 'ws' {
  export interface ClientOptions {
    [key: string]: any
  }
  export class WebSocket {
    static readonly OPEN: number
    static readonly CLOSED: number
    static readonly CLOSING: number
    static readonly CONNECTING: number
    readyState: number
    send(data: any, cb?: (err?: Error) => void): void
    close(code?: number, reason?: string): void
    terminate(): void
    on(event: string, listener: (...args: any[]) => void): this
    once(event: string, listener: (...args: any[]) => void): this
    off(event: string, listener: (...args: any[]) => void): this
    removeListener(event: string, listener: (...args: any[]) => void): this
  }
  export namespace WebSocket {
    export type RawData = Buffer | ArrayBuffer | Buffer[]
  }
  export type RawData = Buffer | ArrayBuffer | Buffer[]
  export default WebSocket
}

declare module '@orca/windows-security' {
  export type WindowsDacl = any
  export const currentUserSid: (...args: any[]) => string
  export const getDaclAces: (...args: any[]) => any[]
  export const setDaclSddl: (...args: any[]) => any
  export const setDaclSddlAsync: (...args: any[]) => Promise<any>
  export const createFileWithDacl: (...args: any[]) => any
  export const readFileWithDacl: (...args: any[]) => any
  export const readGenericCredential: (...args: any[]) => any
  export const writeGenericCredential: (...args: any[]) => any
  export const compareAndWriteGenericCredential: (...args: any[]) => any
  export const grantAccess: (...args: any[]) => any
  export const grantAccessAsync: (...args: any[]) => Promise<any>
  export const clearStdHandleInheritance: (...args: any[]) => any
  export const spawnDetachedIsolated: (...args: any[]) => any
  export const isolatedSpawnBreaksAwayFromJob: (...args: any[]) => boolean
  export const tcpClientOwnerAsync: (...args: any[]) => Promise<any>
  export const driveConnectionsAsync: (...args: any[]) => Promise<any>
  export const dpapiUnprotectData: (...args: any[]) => any
  export const dpapiProtectData: (...args: any[]) => any
  export const hasNativeExport: (...args: any[]) => boolean
}

declare module '@orca/process-host' {
  export const runProcess: (...args: any[]) => Promise<any>
  export const runProcessSync: (...args: any[]) => any
  export const spawnProcess: (...args: any[]) => any
}

declare module '@orca/process-host/*' {
  export const admitProcessTreeKill: (...args: any[]) => any
  export const childProcessHasExited: (...args: any[]) => any
  export class GrowingByteBuffer {
    append(chunk: Uint8Array): void
    appendRetainedSuffix(chunk: Uint8Array, maxBytes: number): void
    clear(): void
    toBuffer(): Buffer
    takeBuffer(): Buffer
  }
  export const windowsSystem32Binary: (...args: any[]) => string
  export const windowsComSpec: (...args: any[]) => string
  export const parseWindowsCmdShim: (...args: any[]) => any
  export type ProcessResult = any
}

declare module 'qrcode/lib/browser' {
  const QRCodeBrowser: any
  export default QRCodeBrowser
}
