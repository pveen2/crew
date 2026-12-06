const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('crewHost', {
  platform: process.platform,
  ...(process.argv.includes('--crew-local-conductor') && {
    startConductor: () => ipcRenderer.invoke('crew:start-conductor'),
  }),
  conductorInfo: () => ipcRenderer.invoke('crew:info'),
  onConductorReady: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('crew:conductor-ready', listener);
    return () => ipcRenderer.removeListener('crew:conductor-ready', listener);
  },
  reauth: () => ipcRenderer.invoke('crew:reauth'),
  updateCheck: () => ipcRenderer.invoke('crew:update-check'),
  updateCheckNow: () => ipcRenderer.invoke('crew:update-check-now'),
  updateApply: () => ipcRenderer.invoke('crew:update-apply'),
  whereInfo: () => ipcRenderer.invoke('crew:where-info'),
  whereSet: (next) => ipcRenderer.invoke('crew:where-set', next),
  signOut: () => ipcRenderer.invoke('crew:sign-out'),
  teamInfo: () => ipcRenderer.invoke('crew:team-info'),
  teamSet: (next) => ipcRenderer.invoke('crew:team-set', next),
  teamChooseFolder: () => ipcRenderer.invoke('crew:team-choose-folder'),
  openExternal: (url) => ipcRenderer.invoke('crew:open-external', url),
  fetchMedia: (url) => ipcRenderer.invoke('crew:fetch-media', url),
  defaultModel: () => ipcRenderer.invoke('crew:default-model'),
  setDefaultModel: (ref) => ipcRenderer.invoke('crew:default-model-set', ref),
  loginRelay: (port, loginId) => ipcRenderer.invoke('crew:login-relay', port, loginId),
  notify: (n) => ipcRenderer.invoke('crew:notify', n),
  setBadge: (count) => ipcRenderer.invoke('crew:badge', count),
  /** A notification was clicked; returns an unsubscribe. */
  onNotificationClick: (cb) => {
    const listener = (_e, tag) => cb(tag);
    ipcRenderer.on('crew:notification-click', listener);
    return () => ipcRenderer.removeListener('crew:notification-click', listener);
  },
  /** Comments on a page in a browser tab (page-notes.cjs): `id` is the tab's webContents id. */
  pageNotes: (id, cmd, arg) => ipcRenderer.invoke('crew:page-notes', id, cmd, arg),
  /** What the page reports while commenting (picks, keys); returns an unsubscribe. */
  onPageNotes: (cb) => {
    const listener = (_e, id, events) => cb(id, events);
    ipcRenderer.on('crew:page-notes-event', listener);
    return () => ipcRenderer.removeListener('crew:page-notes-event', listener);
  },
  /** Image/video pinning on a page in a browser tab (page-pins.cjs): `id` is the tab's webContents id. */
  pagePins: (id, cmd, arg) => ipcRenderer.invoke('crew:page-pins', id, cmd, arg),
  /** What the page reports for pinning (hover, rect, leave, context); returns an unsubscribe. */
  onPagePins: (cb) => {
    const listener = (_e, id, events) => cb(id, events);
    ipcRenderer.on('crew:page-pins-event', listener);
    return () => ipcRenderer.removeListener('crew:page-pins-event', listener);
  },
  /** A web link clicked in a thread, to ask where it opens (LinkPrompt.tsx); returns an unsubscribe. */
  onAskUrl: (cb) => {
    const listener = (_e, url) => cb(url);
    ipcRenderer.on('crew:ask-url', listener);
    return () => ipcRenderer.removeListener('crew:ask-url', listener);
  },
  setLinkTarget: (target) => ipcRenderer.invoke('crew:link-target-set', target),
  /** ⌘T (File → New Tab); returns an unsubscribe. */
  onNewTab: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('crew:new-tab', listener);
    return () => ipcRenderer.removeListener('crew:new-tab', listener);
  },
  /** Web links clicked anywhere in the app; returns an unsubscribe. */
  onOpenUrl: (cb) => {
    const listener = (_e, url) => cb(url);
    ipcRenderer.on('crew:open-url', listener);
    return () => ipcRenderer.removeListener('crew:open-url', listener);
  },
  /** ⌘W (File → Close Tab); returns an unsubscribe. */
  onCloseTab: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('crew:close-tab', listener);
    return () => ipcRenderer.removeListener('crew:close-tab', listener);
  },
  closeWindow: () => ipcRenderer.invoke('crew:close-window'),
  /** A design frame's page drawn offscreen at its real size: PNG bytes (main.cjs). */
  renderDesignFrame: (html, width, height) => ipcRenderer.invoke('crew:render-design-frame', html, width, height),
});
