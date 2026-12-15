'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  getNotificationCategory,
  filterNotifications,
  countNotificationsByCategory,
  groupNotifications
} = require('./notificationHelpers');

test('getNotificationCategory maps notification types accurately', () => {
  assert.equal(getNotificationCategory('room_invite'), 'invite');
  assert.equal(getNotificationCategory('friend_request'), 'friends');
  assert.equal(getNotificationCategory('friend_accepted'), 'friends');
  assert.equal(getNotificationCategory('dm_message'), 'messages');
  assert.equal(getNotificationCategory('content_update'), 'content');
  assert.equal(getNotificationCategory('new_episode'), 'content');
  assert.equal(getNotificationCategory('system'), 'system');
  assert.equal(getNotificationCategory('unknown_future_type'), 'system');
});

test('filterNotifications and countNotificationsByCategory compute exact subsets and counts', () => {
  const sample = [
    { id: '1', type: 'room_invite', read: false, createdAt: 1000 },
    { id: '2', type: 'friend_request', read: false, createdAt: 900 },
    { id: '3', type: 'friend_accepted', read: true, createdAt: 800 },
    { id: '4', type: 'dm_message', read: false, createdAt: 700 },
    { id: '5', type: 'new_episode', read: true, createdAt: 600 }
  ];

  const counts = countNotificationsByCategory(sample);
  assert.deepEqual(counts, {
    all: 5,
    unread: 3,
    invite: 1,
    friends: 2,
    messages: 1,
    content: 1,
    system: 0
  });

  assert.equal(filterNotifications(sample, 'all').length, 5);
  assert.equal(filterNotifications(sample, 'invite').length, 1);
  assert.equal(filterNotifications(sample, 'friends').length, 2);
  assert.equal(filterNotifications(sample, 'messages').length, 1);
  assert.equal(filterNotifications(sample, 'content').length, 1);
});

test('groupNotifications separates unread, today, and earlier cleanly', () => {
  const now = new Date(2026, 11, 14, 15, 0, 0).getTime();
  const earlierToday = new Date(2026, 11, 14, 9, 0, 0).getTime();
  const yesterday = new Date(2026, 11, 13, 22, 0, 0).getTime();

  const items = [
    { id: 'u1', type: 'room_invite', read: false, createdAt: yesterday },
    { id: 't1', type: 'dm_message', read: true, createdAt: earlierToday },
    { id: 'e1', type: 'new_episode', read: true, createdAt: yesterday }
  ];

  const grouped = groupNotifications(items, now);
  assert.deepEqual(grouped.unread.map(x => x.id), ['u1']);
  assert.deepEqual(grouped.today.map(x => x.id), ['t1']);
  assert.deepEqual(grouped.earlier.map(x => x.id), ['e1']);
});
