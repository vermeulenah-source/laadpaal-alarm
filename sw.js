// Service worker: toont pushmeldingen (ook als de app dicht is)
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data.json() } catch { d = {title: 'Laadpaal Alarm', body: e.data ? e.data.text() : ''} }
  e.waitUntil(self.registration.showNotification(d.title || 'Laadpaal Alarm', {
    body: d.body || '', icon: 'icon.png', badge: 'icon.png', tag: d.tag || 'laadpaal', renotify: true, data: {url: d.url || './'}
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({type: 'window', includeUncontrolled: true}).then(cs => cs.length ? cs[0].focus() : self.clients.openWindow(e.notification.data?.url || './')));
});
