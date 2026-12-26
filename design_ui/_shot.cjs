const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
app.whenReady().then(async () => {
  const w = new BrowserWindow({ width: 1240, height: 1850, show: false, webPreferences: { offscreen: true } });
  await w.loadFile(path.join(__dirname, 'mockup_variants.html'));
  setTimeout(async () => {
    try {
      const img = await w.webContents.capturePage();
      fs.writeFileSync(path.join(__dirname, '..', 'shots', 'mockup_variants.png'), img.toPNG());
      console.log('captured');
    } catch (e) { console.log('ERR', e); }
    app.quit();
  }, 900);
});
