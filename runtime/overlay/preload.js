'use strict'

/** 悬浮窗与主进程之间的最小桥：只暴露需要的几个方法，不把 ipcRenderer 整个递出去。 */

const { contextBridge, ipcRenderer } = require('electron')

const LISTEN_CHANNELS = new Set([
  'overlay:open',
  'overlay:reset',
  'overlay:config',
  'overlay:new-conversation',
  'stream:delta',
  'stream:done',
  'stream:error',
  'stream:notice',
  'approval:request',
  'history:opened',
  'theme:apply',
  'overlay:screenshot',
  'overlay:notice',
  'overlay:screenshot-cleared',
  'overlay:state',
])

contextBridge.exposeInMainWorld('summon', {
  ask: (request) => ipcRenderer.invoke('overlay:ask', request),
  hide: () => ipcRenderer.invoke('overlay:hide'),
  copy: (text) => ipcRenderer.invoke('overlay:copy', text),
  approve: (token, allowed) => ipcRenderer.invoke('overlay:approve', { token, allowed }),
  cancel: () => ipcRenderer.invoke('overlay:cancel'),
  captureScreenshot: () => ipcRenderer.invoke('overlay:capture-screenshot'),
  captureRegion: () => ipcRenderer.invoke('overlay:capture-region'),
  openInDsh: () => ipcRenderer.invoke('overlay:open-in-dsh'),
  setInputHeight: (px) => ipcRenderer.invoke('overlay:set-input-height', px),
  setEphemeral: (value) => ipcRenderer.invoke('overlay:set-ephemeral', value),
  setPin: (value) => ipcRenderer.invoke('overlay:set-pin', value),
  newConversation: () => ipcRenderer.invoke('overlay:new-conversation'),
  permissions: () => ipcRenderer.invoke('overlay:permissions'),
  requestPermission: (kind) => ipcRenderer.invoke('overlay:request-permission', kind),
  model: () => ipcRenderer.invoke('overlay:model'),
  resize: (height) => ipcRenderer.send('overlay:resize', height),
  on: (channel, handler) => {
    if (!LISTEN_CHANNELS.has(channel)) throw new Error(`unknown channel: ${channel}`)
    const listener = (_event, payload) => handler(payload)
    ipcRenderer.on(channel, listener)
    return () => ipcRenderer.removeListener(channel, listener)
  },
})
