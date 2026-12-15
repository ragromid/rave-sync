'use strict';

const CATEGORY_BY_TYPE = {
  room_invite: 'invite',
  friend_request: 'friends',
  friend_accepted: 'friends',
  dm_message: 'messages',
  content_update: 'content',
  new_episode: 'content',
  system: 'system'
};

function getNotificationCategory(type) {
  return CATEGORY_BY_TYPE[String(type || '')] || 'system';
}

function filterNotifications(list, category = 'all') {
  const arr = Array.isArray(list) ? list : [];
  if (!category || category === 'all') return arr;
  return arr.filter(n => getNotificationCategory(n?.type) === category);
}

function countNotificationsByCategory(list) {
  const counts = { all: 0, unread: 0, invite: 0, friends: 0, messages: 0, content: 0, system: 0 };
  if (!Array.isArray(list)) return counts;
  for (const n of list) {
    if (!n) continue;
    counts.all += 1;
    if (!n.read) counts.unread += 1;
    const cat = getNotificationCategory(n.type);
    if (Object.prototype.hasOwnProperty.call(counts, cat)) {
      counts[cat] += 1;
    }
  }
  return counts;
}

function groupNotifications(list, nowMs = Date.now()) {
  const unread = [];
  const today = [];
  const earlier = [];
  const startOfToday = new Date(nowMs);
  startOfToday.setHours(0, 0, 0, 0);
  const todayCutoff = startOfToday.getTime();

  for (const n of (Array.isArray(list) ? list : [])) {
    if (!n) continue;
    if (!n.read) {
      unread.push(n);
    } else if (Number(n.createdAt || 0) >= todayCutoff) {
      today.push(n);
    } else {
      earlier.push(n);
    }
  }
  return { unread, today, earlier };
}

module.exports = {
  getNotificationCategory,
  filterNotifications,
  countNotificationsByCategory,
  groupNotifications
};
