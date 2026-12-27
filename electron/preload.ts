import { contextBridge, ipcRenderer } from "electron";
import type { DesktopProjectFolders } from "../src/desktop";

const projectFolders: DesktopProjectFolders = {
  pick: (title) => ipcRenderer.invoke("folder:pick", title),
  last: () => ipcRenderer.invoke("folder:last"),
  remember: (id) => ipcRenderer.invoke("folder:remember", id),
  read: (id, path) => ipcRenderer.invoke("folder:read", id, path),
  write: (id, path, data) => ipcRenderer.invoke("folder:write", id, path, data),
  list: (id, dir) => ipcRenderer.invoke("folder:list", id, dir),
  exists: (id, path) => ipcRenderer.invoke("folder:exists", id, path),
  stat: (id, path) => ipcRenderer.invoke("folder:stat", id, path),
  delete: (id, path) => ipcRenderer.invoke("folder:delete", id, path),
};

contextBridge.exposeInMainWorld("mafterDesktop", {
  isElectron: true,
  minimize: () => ipcRenderer.send("win:minimize"),
  toggleMaximize: () => ipcRenderer.send("win:toggleMaximize"),
  close: () => ipcRenderer.send("win:close"),
  isMaximized: () => ipcRenderer.invoke("win:isMaximized") as Promise<boolean>,
  onMaximizeChange: (cb: (maximized: boolean) => void) => {
    const listener = (_event: unknown, maximized: boolean) => cb(maximized);
    ipcRenderer.on("win:maximizeChanged", listener);
    return () => ipcRenderer.removeListener("win:maximizeChanged", listener);
  },
  projectFolders,
  postFeedback: (payload: unknown) => ipcRenderer.invoke("feedback:post", payload) as Promise<boolean>,
});
