"use strict";
// No caching or fetch interception: diary content and credentials stay out of this worker.
self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
self.addEventListener("push", event => {
  event.waitUntil(self.registration.showNotification("日々の足あと", {
    body: "しばらく生活記録が更新されていません。",
    tag: "hibi-record-reminder",
    icon: new URL("reminder-icon.svg", self.registration.scope).href
  }));
});
self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil((async () => {
    const target = new URL(self.registration.scope);
    const windows = await self.clients.matchAll({type:"window", includeUncontrolled:true});
    for (const client of windows) {
      const url = new URL(client.url);
      if (url.origin === target.origin && url.pathname.startsWith(target.pathname)
          && url.searchParams.get("view") !== "1" && !url.hash.startsWith("#read=")) {
        return client.focus();
      }
    }
    return self.clients.openWindow(target.href);
  })());
});
