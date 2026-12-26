const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
app.whenReady().then(async () => {
  const w = new BrowserWindow({ width: 1280, height: 840, show: false, webPreferences: { offscreen: true, preload: path.join(__dirname, '_fakepreload.cjs'), contextIsolation: true, sandbox: false } });
  await w.loadFile(path.join(__dirname, '..', 'dist-ui', 'index.html'));
  setTimeout(async () => {
    try {
      const img = await w.webContents.capturePage();
      fs.writeFileSync(path.join(__dirname, '..', 'shots', 'ui_v080.png'), img.toPNG());
      console.log('captured preview');
    } catch (e) { console.log('ERR', e); }
    app.quit();
  }, 1200);
});
