const { contextBridge, ipcRenderer } = require('electron');

function on(channel) {
  return (cb) => {
    const h = (_e, data) => cb(data);
    ipcRenderer.on(channel, h);
    return () => ipcRenderer.removeListener(channel, h);
  };
}

contextBridge.exposeInMainWorld('desk', {
  init: () => ipcRenderer.invoke('desk:init'),
  send: (payload) => ipcRenderer.invoke('desk:send', payload),
  plan: (payload) => ipcRenderer.invoke('desk:plan', payload),
  cancelPlan: () => ipcRenderer.invoke('desk:cancel-plan'),
  dispatchPlan: (payload) => ipcRenderer.invoke('desk:dispatch-plan', payload),
  cancel: (turnId) => ipcRenderer.invoke('desk:cancel', turnId),
  resetSession: (payload) => ipcRenderer.invoke('desk:reset-session', payload),
  createRoom: (payload) => ipcRenderer.invoke('desk:create-room', payload),
  renameRoom: (payload) => ipcRenderer.invoke('desk:rename-room', payload),
  deleteRoom: (payload) => ipcRenderer.invoke('desk:delete-room', payload),
  getLog: (payload) => ipcRenderer.invoke('desk:get-log', payload),
  openArtifact: (payload) => ipcRenderer.invoke('desk:open-artifact', payload),
  onMessage: on('desk:message'),
  onDelivery: on('desk:delivery'),
  onEvent: on('desk:event'),
  onRoom: on('desk:room'),
});
