// Service worker: lets phones install the board as an app, and shows Agent Hub notifications.
// It caches nothing. Every page and API call goes to the network as before, so the board never
// shows stale numbers and nothing private is stored on the phone.
//
// Pushes arrive empty (see lib/hub/push.js). On each one this asks the board what's waiting,
// signed in as David with his own cookie, and shows that. Message text never goes through the push service.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {});

const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

async function buildNotification() {
  try {
    const res = await fetch("/api/hub?r=/summary", { credentials: "same-origin", cache: "no-store" });
    if (res.status === 401) return { title: "Agent Hub", body: "Something's waiting. Sign in to see it.", url: "/login.html" };
    const s = await res.json();
    if (s.approvals_waiting) {
      const a = s.approvals[0];
      return {
        title: s.approvals_waiting > 1 ? `${s.approvals_waiting} approvals waiting` : `@${a.agent} needs your approval`,
        body: clip(a.action, 160), url: "/agents.html#approvals", urgent: true,
      };
    }
    if (s.latest && s.latest.length) {
      const m = s.latest[0];
      return {
        title: s.unread > 1 ? `${s.unread} new in Agent Hub` : `@${m.sender} in “${clip(m.thread_title, 40)}”`,
        body: clip(m.body, 160), url: `/agents.html#thread-${m.thread_id}`,
      };
    }
    return { title: "Agent Hub", body: "You're all caught up.", url: "/agents.html" };
  } catch {
    return { title: "Agent Hub", body: "New activity in Agent Hub.", url: "/agents.html" };
  }
}

self.addEventListener("push", event => {
  event.waitUntil((async () => {
    const n = await buildNotification();
    await self.registration.showNotification(n.title, {
      body: n.body, tag: "agent-hub", renotify: true, requireInteraction: !!n.urgent,
      icon: "/icons/icon-192.png", badge: "/icons/icon-192.png", data: { url: n.url },
    });
  })());
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || "/agents.html", self.location.origin).href;
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const w of wins) {
      if (new URL(w.url).origin === self.location.origin && "focus" in w) { await w.navigate(url).catch(() => {}); return w.focus(); }
    }
    return self.clients.openWindow(url);
  })());
});
