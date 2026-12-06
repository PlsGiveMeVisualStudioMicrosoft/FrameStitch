'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const INVOKE = new Set([
  'media:probe', 'media:analyze', 'media:detectBlack', 'media:proxy', 'export:plan', 'export:run', 'task:cancel',
  'app:info', 'dialog:openMedia', 'dialog:locate', 'dialog:openProject', 'dialog:saveProject', 'dialog:exportPath',
  'fs:readText', 'fs:writeText', 'fs:exists', 'path:info', 'shell:showItem', 'shell:openPath', 'app:setTitle',
  'ffmpeg:status', 'ffmpeg:download', 'ffmpeg:choose', 'app:selftest', 'audio:probe', 'audio:prepare', 'sync:run', 'media:probeAny', 'dialog:openRecordings',
  'fonts:list', 'fonts:info', 'fonts:read', 'dialog:openFont', 'dialog:locateFont', 'fx:cacheDir', 'fx:write', 'clip:reverse', 'image:read',
]);
const EVENTS = new Set(['task:progress', 'menu', 'app:close-requested']);

contextBridge.exposeInMainWorld('api', {
  invoke: (ch, ...args) => {
    if (!INVOKE.has(ch)) throw new Error(`Blocked channel ${ch}`);
    return ipcRenderer.invoke(ch, ...args);
  },
  on: (ch, fn) => {
    if (!EVENTS.has(ch)) throw new Error(`Blocked channel ${ch}`);
    const l = (e, ...a) => fn(...a);
    ipcRenderer.on(ch, l);
    return () => ipcRenderer.removeListener(ch, l);
  },
  confirmClose: () => ipcRenderer.send('app:close-confirmed'),
  pathForFile: (f) => webUtils.getPathForFile(f),
  platform: process.platform,
});
