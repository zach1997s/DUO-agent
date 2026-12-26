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
  cancel: (turnId) => ipcRenderer.invoke('desk:cancel', turnId),
  resetSession: (memberId) => ipcRenderer.invoke('desk:reset-session', memberId),
  onMessage: on('desk:message'),
  onDelivery: on('desk:delivery'),
  onEvent: on('desk:event'),
});
