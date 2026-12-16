import { contextBridge, ipcRenderer } from 'electron';

export type DesktopMenuAction =
  | 'new-session'
  | 'open-workspace'
  | 'open-settings'
  | 'toggle-sidebar'
  | 'toggle-inspector'
  | 'command-palette';

const platform: 'macos' | 'windows' | 'linux' =
  process.platform === 'darwin'
    ? 'macos'
    : process.platform === 'win32'
      ? 'windows'
      : 'linux';

contextBridge.exposeInMainWorld('agentOfficeDesktop', {
  platform,
  arch: process.arch,
  getKernelSession: (): Promise<string> => ipcRenderer.invoke('desktop:kernel-session'),
  selectWorkspaceDirectory: (): Promise<string | null> =>
    ipcRenderer.invoke('desktop:select-workspace'),
  openExternal: (url: string): Promise<void> =>
    ipcRenderer.invoke('desktop:open-external', url),
  getAppVersion: (): Promise<string> => ipcRenderer.invoke('desktop:get-app-version'),
  onMenuAction: (callback: (action: DesktopMenuAction) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, action: DesktopMenuAction) => {
      callback(action);
    };
    ipcRenderer.on('desktop:menu-action', handler);
    return () => {
      ipcRenderer.removeListener('desktop:menu-action', handler);
    };
  },
});
