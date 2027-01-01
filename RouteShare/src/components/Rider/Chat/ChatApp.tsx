import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  SafeAreaView,
  View,
  Text,
  TextInput,
  TouchableOpacity,
  FlatList,
  Modal,
  StyleSheet,
  useWindowDimensions,
  Pressable,
  ActivityIndicator,
  Alert,
  Platform,
  KeyboardAvoidingView,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Sidebar } from '../Sidebar';
import AsyncStorage from '../../lib/storage';
import { API_URL } from '../../config';
import { getSocket } from '../../lib/socket';

const COLORS = {
  bg: '#F4F5F7',
  card: '#FFFFFF',
  brand: '#FF6659',
  brandDark: '#E9564A',
  brandTint: '#FFEDEC',
  text: '#1A1B1F',
  muted: '#6B7280',
  faint: '#9CA3AF',
  border: '#E7E8EC',
  green: '#2ECC71',
  greenSoft: '#E8F9EF',
  systemBg: '#F1F3F5',
};

const QUICK_REPLIES = [
  "I'm at the pickup point.",
  "I'll be there shortly.",
  "I'm running late.",
  'Can you share your location?',
  'Please confirm the pickup point.',
  'Where are you currently?',
];

type FilterKey = 'all' | 'active' | 'past';

interface InboxItem {
  conversation_id: number;
  ride_type: 'SOLO' | 'SHARED' | 'DIRECT';
  is_group: boolean;
  title: string | null;
  ride_id: number | null;
  shared_ride_id: number | null;
  muted: boolean;
  unread_count: number;
  last_message_type: string | null;
  last_message_content: string | null;
  last_message_at: string | null;
  ride_status: string;
  pickup_label: string | null;
  destination_label: string | null;
  fare: number | string | null;
  ride_date: string | null;
  driver_id: number | null;
  driver_name: string | null;
  other_user_id: number | null;
  other_user_name: string | null;
  participant_count: number;
}

interface ChatMessage {
  id: string;
  conversation_id: string;
  sender_id: string | null;
  sender_name: string;
  message_type: 'text' | 'system' | 'location' | 'image' | 'file' | 'audio';
  content: string;
  created_at: string;
  pending?: boolean;
  failed?: boolean;
}

function formatShortTime(iso?: string | null) {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatPreview(item: InboxItem) {
  if (!item.last_message_content) return 'No messages yet';
  if (item.last_message_type === 'system') return `• ${item.last_message_content}`;
  if (item.last_message_type === 'location') return '📍 Location shared';
  return item.last_message_content;
}

function getDisplayTitle(item: InboxItem) {
  if (item.is_group) {
    return item.title || `Shared Ride #${item.shared_ride_id ?? item.ride_id ?? ''}`;
  }
  return item.other_user_name || item.driver_name || item.title || 'RouteShare Conversation';
}

function isRideActive(status?: string | null) {
  const s = String(status || '').toLowerCase();
  return [
    'active', 'in_progress', 'accepted', 'driver_arrived',
    'requested', 'pending_driver_approval', 'boarding_verification_pending', 'boarded',
  ].includes(s);
}

export default function ChatApp() {
  const router = useRouter();
  const { width } = useWindowDimensions();
  const isWide = width >= 900;

  const params = useLocalSearchParams<{ name?: string | string[] }>();
  const riderName = (Array.isArray(params.name) ? params.name[0] : params.name)?.trim() || 'Rider';

  const [myUserId, setMyUserId] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterKey>('all');
  const [search, setSearch] = useState('');
  const [inbox, setInbox] = useState<InboxItem[]>([]);
  const [inboxLoading, setInboxLoading] = useState(true);

  const [activeConv, setActiveConv] = useState<InboxItem | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [rideCardExpanded, setRideCardExpanded] = useState(false);
  const [inputText, setInputText] = useState('');
  const [menuVisible, setMenuVisible] = useState(false);
  const [inChatSearch, setInChatSearch] = useState('');
  const [showInChatSearch, setShowInChatSearch] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const listRef = useRef<FlatList<ChatMessage>>(null);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 2400);
  };

  const loadInbox = useCallback(async (uid: string, activeFilter: FilterKey = filter) => {
    try {
      const res = await fetch(`${API_URL}/chat/inbox/${uid}?filter=${activeFilter}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setInbox(Array.isArray(data?.conversations) ? data.conversations : []);
    } catch (err) {
      console.error('Failed to load inbox:', err);
    } finally {
      setInboxLoading(false);
    }
  }, [filter]);

  const loadMessages = useCallback(async (convId: number) => {
    try {
      setMessagesLoading(true);
      const res = await fetch(`${API_URL}/chat/${convId}/messages`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const rows = Array.isArray(data?.messages) ? data.messages : [];
      setMessages(
        rows.map((r: any) => ({
          id: String(r.id),
          conversation_id: String(r.conversation_id),
          sender_id: r.sender_id != null ? String(r.sender_id) : null,
          sender_name: r.sender_name || (r.message_type === 'system' ? 'RouteShare' : 'User'),
          message_type: r.message_type || 'text',
          content: r.content || '',
          created_at: r.created_at,
        }))
      );
      if (myUserId) {
        await fetch(`${API_URL}/chat/${convId}/read`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userId: Number(myUserId) }),
        });
        setInbox((prev) =>
          prev.map((c) => (c.conversation_id === convId ? { ...c, unread_count: 0 } : c))
        );
      }
    } catch (err) {
      console.error('Failed to load messages:', err);
      showToast('Could not load messages.');
    } finally {
      setMessagesLoading(false);
    }
  }, [myUserId]);

  useEffect(() => {
    (async () => {
      const uid = await AsyncStorage.getItem('userId');
      if (!uid) {
        setInboxLoading(false);
        return;
      }
      setMyUserId(uid);
      loadInbox(uid, filter);
    })();
  }, [filter, loadInbox]);

  // Real-time Socket.IO listener for new messages and ride activity cards
  useEffect(() => {
    if (!myUserId) return;
    const socket = getSocket();
    const join = () => {
      socket.emit('user_online', { userId: myUserId });
      socket.emit('rider_online', { riderId: myUserId });
    };
    if (socket.connected) join();
    else socket.once('connect', join);

    const handleIncoming = (payload: any) => {
      loadInbox(myUserId, filter);
      if (activeConv && String(payload?.conversationId) === String(activeConv.conversation_id) && payload?.message) {
        const incoming = payload.message;
        setMessages((prev) => {
          if (prev.some((m) => String(m.id) === String(incoming.id))) return prev;
          return [
            ...prev,
            {
              id: String(incoming.id),
              conversation_id: String(incoming.conversation_id),
              sender_id: incoming.sender_id != null ? String(incoming.sender_id) : null,
              sender_name: incoming.sender_name || 'User',
              message_type: incoming.message_type || 'text',
              content: incoming.content || '',
              created_at: incoming.created_at || new Date().toISOString(),
            },
          ];
        });
      }
    };

    socket.on('chat_message_received', handleIncoming);
    socket.on('chat_message_notification', () => loadInbox(myUserId, filter));
    return () => {
      socket.off('chat_message_received', handleIncoming);
    };
  }, [myUserId, activeConv, filter, loadInbox]);

  const totalUnread = useMemo(
    () => inbox.reduce((sum, c) => sum + (Number(c.unread_count) || 0), 0),
    [inbox]
  );

  const filteredInbox = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return inbox;
    return inbox.filter((c) => {
      const hay = `${getDisplayTitle(c)} ${c.pickup_label || ''} ${c.destination_label || ''} ${c.last_message_content || ''}`.toLowerCase();
      return hay.includes(q);
    });
  }, [inbox, search]);

  const visibleMessages = useMemo(() => {
    const q = inChatSearch.trim().toLowerCase();
    if (!q) return messages;
    return messages.filter((m) => m.content.toLowerCase().includes(q));
  }, [messages, inChatSearch]);

  const openConversation = (item: InboxItem) => {
    setActiveConv(item);
    setRideCardExpanded(false);
    setShowInChatSearch(false);
    setInChatSearch('');
    loadMessages(item.conversation_id);
  };

  const sendMessage = async (textToSend: string) => {
    const trimmed = textToSend.trim();
    if (!trimmed || !activeConv || !myUserId) return;

    const tempId = `temp-${Date.now()}`;
    const optimistic: ChatMessage = {
      id: tempId,
      conversation_id: String(activeConv.conversation_id),
      sender_id: myUserId,
      sender_name: riderName,
      message_type: 'text',
      content: trimmed,
      created_at: new Date().toISOString(),
      pending: true,
    };
    setMessages((prev) => [...prev, optimistic]);
    setInputText('');

    try {
      const res = await fetch(`${API_URL}/chat/${activeConv.conversation_id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          senderId: Number(myUserId),
          messageType: 'text',
          content: trimmed,
          fileUrl: null,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Failed to send');

      const saved = data?.message;
      setMessages((prev) =>
        prev.map((m) =>
          m.id === tempId
            ? { ...m, id: String(saved?.id ?? tempId), pending: false, created_at: saved?.created_at || m.created_at }
            : m
        )
      );
      getSocket().emit('chat_message_notification', {
        conversationId: String(activeConv.conversation_id),
        senderId: String(myUserId),
        messageId: saved?.id ? String(saved.id) : null,
        messageType: 'text',
        message: trimmed,
      });
      loadInbox(myUserId, filter);
    } catch {
      setMessages((prev) => prev.map((m) => (m.id === tempId ? { ...m, pending: false, failed: true } : m)));
      showToast('Message failed to send.');
    }
  };

  const openRideDetails = () => {
    if (!activeConv) return;
    router.push({
      pathname: '/confirmPage',
      params: {
        rideType: activeConv.ride_type === 'SHARED' ? 'SHARED' : 'SOLO',
        requestId: String(activeConv.shared_ride_id ?? activeConv.ride_id ?? ''),
        rideId: String(activeConv.shared_ride_id ?? activeConv.ride_id ?? ''),
        pickup: activeConv.pickup_label || '',
        destination: activeConv.destination_label || '',
        price: String(activeConv.fare ?? ''),
        driverName: activeConv.driver_name || '',
        driverId: String(activeConv.driver_id ?? ''),
      },
    });
  };

  const handleMute = async () => {
    if (!activeConv || !myUserId) return;
    const nextMuted = !activeConv.muted;
    await fetch(`${API_URL}/chat/${activeConv.conversation_id}/mute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: Number(myUserId), muted: nextMuted }),
    });
    setActiveConv({ ...activeConv, muted: nextMuted });
    loadInbox(myUserId, filter);
    setMenuVisible(false);
    showToast(nextMuted ? 'Notifications muted' : 'Notifications unmuted');
  };

  const handleBlock = async () => {
    if (!activeConv?.other_user_id || !myUserId) return;
    await fetch(`${API_URL}/chat/block`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blockerId: Number(myUserId), blockedId: activeConv.other_user_id }),
    });
    setMenuVisible(false);
    showToast('User blocked');
  };

  const handleReport = async () => {
    if (!activeConv?.other_user_id || !myUserId) return;
    await fetch(`${API_URL}/chat/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reporterId: Number(myUserId),
        reportedUserId: activeConv.other_user_id,
        conversationId: activeConv.conversation_id,
        reason: 'Reported from chat',
      }),
    });
    setMenuVisible(false);
    showToast('Report submitted');
  };

  const handleSidebarSelect = (key: string) => {
    if (key === 'ride') router.push({ pathname: '/rider', params: { name: riderName, username: riderName } });
    if (key === 'activity') router.push({ pathname: '/previousActivity', params: { name: riderName, username: riderName } });
    if (key === 'ongoing_rides') router.push({ pathname: '/shareRide', params: { name: riderName, username: riderName } });
  };

  const showInbox = isWide || !activeConv;
  const showThread = !!activeConv;

  return (
    <SafeAreaView style={styles.root}>
      {isWide && (
        <Sidebar activeKey="chat" onSelectItem={handleSidebarSelect} user={{ name: riderName, profileLabel: 'View profile' }} />
      )}

      <View style={styles.body}>
        {/* ---------------- INBOX ---------------- */}
        {showInbox && (
          <View style={[styles.inboxPane, isWide && styles.inboxPaneWide]}>
            <View style={styles.inboxHeader}>
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                <Text style={styles.inboxTitle}>Messages</Text>
                {totalUnread > 0 && (
                  <View style={styles.unreadPill}>
                    <Text style={styles.unreadPillText}>{totalUnread} unread</Text>
                  </View>
                )}
              </View>
              <Text style={styles.inboxSubtitle}>Your ride conversations in one place.</Text>

              <View style={styles.searchWrap}>
                <Ionicons name="search" size={16} color={COLORS.muted} />
                <TextInput
                  style={styles.searchInput}
                  placeholder="Search users or rides..."
                  placeholderTextColor={COLORS.faint}
                  value={search}
                  onChangeText={setSearch}
                />
              </View>

              <View style={styles.filterRow}>
                {(['all', 'active', 'past'] as FilterKey[]).map((key) => {
                  const active = filter === key;
                  const label = key === 'all' ? 'All' : key === 'active' ? 'Active Rides' : 'Past Rides';
                  return (
                    <TouchableOpacity
                      key={key}
                      style={[styles.filterChip, active && styles.filterChipActive]}
                      onPress={() => setFilter(key)}
                    >
                      <Text style={[styles.filterChipText, active && styles.filterChipTextActive]}>{label}</Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
            </View>

            {inboxLoading ? (
              <ActivityIndicator color={COLORS.brand} style={{ marginTop: 40 }} />
            ) : filteredInbox.length === 0 ? (
              <View style={styles.emptyBox}>
                <Ionicons name="chatbubbles-outline" size={38} color={COLORS.faint} />
                <Text style={styles.emptyText}>No conversations found for this filter.</Text>
              </View>
            ) : (
              <FlatList
                data={filteredInbox}
                keyExtractor={(item) => String(item.conversation_id)}
                renderItem={({ item }) => {
                  const selected = activeConv?.conversation_id === item.conversation_id;
                  const active = isRideActive(item.ride_status);
                  const title = getDisplayTitle(item);
                  return (
                    <TouchableOpacity
                      style={[styles.convRow, selected && styles.convRowSelected]}
                      onPress={() => openConversation(item)}
                    >
                      <View style={[styles.avatar, item.is_group && { backgroundColor: COLORS.brandTint }]}>
                        {item.is_group ? (
                          <Ionicons name="people" size={20} color={COLORS.brand} />
                        ) : (
                          <Text style={styles.avatarText}>{title.charAt(0).toUpperCase()}</Text>
                        )}
                      </View>
                      <View style={{ flex: 1, marginLeft: 12 }}>
                        <View style={styles.convTopLine}>
                          <Text style={styles.convName} numberOfLines={1}>{title}</Text>
                          <Text style={styles.convTime}>{formatShortTime(item.last_message_at)}</Text>
                        </View>
                        <Text style={styles.convPreview} numberOfLines={1}>
                          {item.muted ? '🔕 ' : ''}{formatPreview(item)}
                        </Text>
                        <View style={styles.convMetaLine}>
                          <View style={[styles.statusBadge, active ? styles.statusActive : styles.statusPast]}>
                            <Text style={[styles.statusText, active ? { color: COLORS.green } : { color: COLORS.muted }]}>
                              {active ? 'Active' : 'Completed'}
                            </Text>
                          </View>
                          {!!item.pickup_label && (
                            <Text style={styles.routeSnippet} numberOfLines={1}>
                              {item.pickup_label.split(',')[0]} → {(item.destination_label || '').split(',')[0]}
                            </Text>
                          )}
                          {item.unread_count > 0 && (
                            <View style={styles.unreadBadge}>
                              <Text style={styles.unreadBadgeText}>{item.unread_count}</Text>
                            </View>
                          )}
                        </View>
                      </View>
                    </TouchableOpacity>
                  );
                }}
              />
            )}
          </View>
        )}

        {/* ---------------- CONVERSATION ---------------- */}
        {showThread && activeConv ? (
          <KeyboardAvoidingView
            style={styles.chatPane}
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          >
            {/* Header */}
            <View style={styles.chatHeader}>
              {!isWide && (
                <TouchableOpacity onPress={() => setActiveConv(null)} style={{ marginRight: 10 }}>
                  <Ionicons name="arrow-back" size={22} color={COLORS.text} />
                </TouchableOpacity>
              )}
              <View style={[styles.avatar, { width: 40, height: 40, borderRadius: 20 }]}>
                {activeConv.is_group ? (
                  <Ionicons name="people" size={18} color={COLORS.brand} />
                ) : (
                  <Text style={styles.avatarText}>{getDisplayTitle(activeConv).charAt(0).toUpperCase()}</Text>
                )}
              </View>
              <View style={{ flex: 1, marginLeft: 10 }}>
                <Text style={styles.chatTitle} numberOfLines={1}>{getDisplayTitle(activeConv)}</Text>
                <Text style={styles.chatSubtitle}>
                  {activeConv.is_group
                    ? `${activeConv.participant_count} participants`
                    : isRideActive(activeConv.ride_status)
                    ? 'Active ride'
                    : 'Past ride'}
                </Text>
              </View>
              <TouchableOpacity onPress={() => setMenuVisible(true)} style={{ padding: 6 }}>
                <Ionicons name="ellipsis-vertical" size={20} color={COLORS.text} />
              </TouchableOpacity>
            </View>

            {/* In-chat search bar */}
            {showInChatSearch && (
              <View style={styles.inChatSearchRow}>
                <TextInput
                  style={styles.inChatSearchInput}
                  placeholder="Search in conversation..."
                  value={inChatSearch}
                  onChangeText={setInChatSearch}
                />
                <TouchableOpacity onPress={() => { setShowInChatSearch(false); setInChatSearch(''); }}>
                  <Ionicons name="close" size={18} color={COLORS.muted} />
                </TouchableOpacity>
              </View>
            )}

            {/* Expandable Ride Information Card */}
            {(activeConv.ride_id || activeConv.shared_ride_id) && (
              <TouchableOpacity
                style={styles.rideCard}
                onPress={() => setRideCardExpanded((v) => !v)}
                activeOpacity={0.85}
              >
                <View style={styles.rideCardTop}>
                  <Ionicons name="car-outline" size={16} color={COLORS.brand} />
                  <Text style={styles.rideCardTitle}>
                    {activeConv.ride_type === 'SHARED' ? 'Shared Ride' : 'Ride'} #{activeConv.shared_ride_id ?? activeConv.ride_id}
                  </Text>
                  <Text style={styles.rideCardFare}>{activeConv.fare ? `₹${activeConv.fare}` : ''}</Text>
                  <Ionicons name={rideCardExpanded ? 'chevron-up' : 'chevron-down'} size={16} color={COLORS.muted} />
                </View>
                {rideCardExpanded && (
                  <View style={styles.rideCardDetails}>
                    <Text style={styles.rideDetailText}>Driver: {activeConv.driver_name || '—'}</Text>
                    <Text style={styles.rideDetailText}>From: {activeConv.pickup_label || '—'}</Text>
                    <Text style={styles.rideDetailText}>To: {activeConv.destination_label || '—'}</Text>
                    <Text style={styles.rideDetailText}>Status: {String(activeConv.ride_status || '').toUpperCase()}</Text>
                    <TouchableOpacity onPress={openRideDetails} style={styles.viewRideBtn}>
                      <Text style={styles.viewRideBtnText}>View Ride Details</Text>
                    </TouchableOpacity>
                  </View>
                )}
              </TouchableOpacity>
            )}

            {/* Messages */}
            {messagesLoading ? (
              <ActivityIndicator color={COLORS.brand} style={{ flex: 1 }} />
            ) : visibleMessages.length === 0 ? (
              <View style={styles.emptyBox}>
                <Text style={styles.emptyText}>No messages yet. Say hello below.</Text>
              </View>
            ) : (
              <FlatList
                ref={listRef}
                data={visibleMessages}
                keyExtractor={(m) => m.id}
                contentContainerStyle={{ padding: 16 }}
                onContentSizeChange={() => listRef.current?.scrollToEnd({ animated: false })}
                renderItem={({ item }) => {
                  if (item.message_type === 'system') {
                    return (
                      <View style={styles.systemCard}>
                        <Ionicons name="information-circle-outline" size={14} color={COLORS.muted} />
                        <Text style={styles.systemText}>{item.content}</Text>
                      </View>
                    );
                  }
                  const mine = String(item.sender_id) === String(myUserId);
                  return (
                    <View style={[styles.msgWrap, mine ? styles.msgRight : styles.msgLeft]}>
                      {!mine && activeConv.is_group && (
                        <Text style={styles.senderLabel}>{item.sender_name}</Text>
                      )}
                      <View style={[styles.bubble, mine ? styles.bubbleMine : styles.bubbleTheirs]}>
                        <Text style={mine ? styles.bubbleTextMine : styles.bubbleTextTheirs}>
                          {item.content}
                        </Text>
                      </View>
                      <Text style={styles.msgTime}>
                        {formatShortTime(item.created_at)}
                        {mine ? (item.failed ? ' • Failed' : item.pending ? ' • Sending…' : ' • Sent') : ''}
                      </Text>
                    </View>
                  );
                }}
              />
            )}

            {/* Quick Replies */}
            <View style={styles.quickRow}>
              <FlatList
                horizontal
                showsHorizontalScrollIndicator={false}
                data={QUICK_REPLIES}
                keyExtractor={(q) => q}
                renderItem={({ item }) => (
                  <TouchableOpacity style={styles.quickChip} onPress={() => sendMessage(item)}>
                    <Text style={styles.quickChipText}>{item}</Text>
                  </TouchableOpacity>
                )}
              />
            </View>

            {/* Input Bar */}
            <View style={styles.inputBar}>
              <TextInput
                style={styles.input}
                placeholder="Write a message..."
                placeholderTextColor={COLORS.faint}
                value={inputText}
                onChangeText={setInputText}
                onSubmitEditing={() => sendMessage(inputText)}
              />
              <TouchableOpacity
                style={[styles.sendBtn, !inputText.trim() && { opacity: 0.45 }]}
                disabled={!inputText.trim()}
                onPress={() => sendMessage(inputText)}
              >
                <Ionicons name="send" size={18} color="#fff" />
              </TouchableOpacity>
            </View>
          </KeyboardAvoidingView>
        ) : isWide ? (
          <View style={[styles.chatPane, styles.emptyBox]}>
            <Ionicons name="chatbubble-ellipses-outline" size={44} color={COLORS.faint} />
            <Text style={styles.emptyText}>Select a conversation to start messaging</Text>
          </View>
        ) : null}
      </View>

      {/* 3-Dot Menu */}
      <Modal visible={menuVisible} transparent animationType="fade" onRequestClose={() => setMenuVisible(false)}>
        <Pressable style={styles.modalBackdrop} onPress={() => setMenuVisible(false)}>
          <View style={styles.menuCard}>
            <TouchableOpacity style={styles.menuItem} onPress={() => { setMenuVisible(false); openRideDetails(); }}>
              <Text style={styles.menuText}>View Ride Details</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.menuItem} onPress={() => { setMenuVisible(false); setShowInChatSearch(true); }}>
              <Text style={styles.menuText}>Search in Conversation</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.menuItem} onPress={handleMute}>
              <Text style={styles.menuText}>{activeConv?.muted ? 'Unmute Notifications' : 'Mute Notifications'}</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.menuItem} onPress={handleReport}>
              <Text style={[styles.menuText, { color: COLORS.brandDark }]}>Report User</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.menuItem} onPress={handleBlock}>
              <Text style={[styles.menuText, { color: COLORS.brandDark }]}>Block User</Text>
            </TouchableOpacity>
          </View>
        </Pressable>
      </Modal>

      {toast && (
        <View style={styles.toast}>
          <Text style={styles.toastText}>{toast}</Text>
        </View>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, flexDirection: 'row', backgroundColor: COLORS.bg },
  body: { flex: 1, flexDirection: 'row' },
  inboxPane: { flex: 1, backgroundColor: COLORS.card, borderRightWidth: 1, borderColor: COLORS.border },
  inboxPaneWide: { maxWidth: 360 },
  inboxHeader: { padding: 16, borderBottomWidth: 1, borderColor: COLORS.border },
  inboxTitle: { fontSize: 22, fontWeight: '800', color: COLORS.text },
  inboxSubtitle: { fontSize: 12.5, color: COLORS.muted, marginTop: 2, marginBottom: 12 },
  unreadPill: { backgroundColor: COLORS.brandTint, paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999 },
  unreadPillText: { fontSize: 11.5, fontWeight: '700', color: COLORS.brandDark },
  searchWrap: { flexDirection: 'row', alignItems: 'center', backgroundColor: COLORS.bg, borderRadius: 12, paddingHorizontal: 12, height: 40, gap: 8 },
  searchInput: { flex: 1, fontSize: 14, color: COLORS.text },
  filterRow: { flexDirection: 'row', gap: 8, marginTop: 12 },
  filterChip: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999, backgroundColor: COLORS.bg },
  filterChipActive: { backgroundColor: COLORS.brand },
  filterChipText: { fontSize: 12, fontWeight: '600', color: COLORS.muted },
  filterChipTextActive: { color: '#fff' },
  convRow: { flexDirection: 'row', padding: 14, borderBottomWidth: 1, borderColor: COLORS.border, alignItems: 'center' },
  convRowSelected: { backgroundColor: COLORS.brandTint },
  avatar: { width: 46, height: 46, borderRadius: 23, backgroundColor: COLORS.bg, alignItems: 'center', justifyContent: 'center' },
  avatarText: { fontSize: 16, fontWeight: '800', color: COLORS.brand },
  convTopLine: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  convName: { fontSize: 14.5, fontWeight: '700', color: COLORS.text, flex: 1, marginRight: 8 },
  convTime: { fontSize: 11, color: COLORS.faint },
  convPreview: { fontSize: 12.5, color: COLORS.muted, marginTop: 2 },
  convMetaLine: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 6 },
  statusBadge: { paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999 },
  statusActive: { backgroundColor: COLORS.greenSoft },
  statusPast: { backgroundColor: COLORS.bg },
  statusText: { fontSize: 10.5, fontWeight: '700' },
  routeSnippet: { fontSize: 11, color: COLORS.faint, flex: 1 },
  unreadBadge: { backgroundColor: COLORS.brand, borderRadius: 999, minWidth: 20, height: 20, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 6 },
  unreadBadgeText: { color: '#fff', fontSize: 10.5, fontWeight: '800' },

  chatPane: { flex: 1, backgroundColor: COLORS.bg },
  chatHeader: { flexDirection: 'row', alignItems: 'center', backgroundColor: COLORS.card, paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1, borderColor: COLORS.border },
  chatTitle: { fontSize: 15.5, fontWeight: '800', color: COLORS.text },
  chatSubtitle: { fontSize: 12, color: COLORS.muted },
  inChatSearchRow: { flexDirection: 'row', alignItems: 'center', backgroundColor: COLORS.card, paddingHorizontal: 16, paddingVertical: 8, borderBottomWidth: 1, borderColor: COLORS.border, gap: 8 },
  inChatSearchInput: { flex: 1, fontSize: 13.5, color: COLORS.text },
  rideCard: { margin: 12, marginBottom: 4, backgroundColor: COLORS.card, borderRadius: 14, padding: 12, borderWidth: 1, borderColor: COLORS.border },
  rideCardTop: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  rideCardTitle: { fontSize: 13, fontWeight: '700', color: COLORS.text, flex: 1 },
  rideCardFare: { fontSize: 13.5, fontWeight: '800', color: COLORS.brand },
  rideCardDetails: { marginTop: 10, paddingTop: 10, borderTopWidth: 1, borderColor: COLORS.border, gap: 4 },
  rideDetailText: { fontSize: 12.5, color: COLORS.muted },
  viewRideBtn: { alignSelf: 'flex-start', marginTop: 6, backgroundColor: COLORS.brandTint, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999 },
  viewRideBtnText: { fontSize: 12, fontWeight: '700', color: COLORS.brandDark },

  systemCard: { alignSelf: 'center', flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: COLORS.systemBg, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999, marginVertical: 8, maxWidth: '90%' },
  systemText: { fontSize: 12, color: COLORS.muted, fontWeight: '600' },
  msgWrap: { marginBottom: 10, maxWidth: '78%' },
  msgRight: { alignSelf: 'flex-end', alignItems: 'flex-end' },
  msgLeft: { alignSelf: 'flex-start', alignItems: 'flex-start' },
  senderLabel: { fontSize: 11, fontWeight: '700', color: COLORS.brandDark, marginBottom: 3 },
  bubble: { borderRadius: 16, paddingHorizontal: 14, paddingVertical: 10 },
  bubbleMine: { backgroundColor: COLORS.brand, borderBottomRightRadius: 4 },
  bubbleTheirs: { backgroundColor: COLORS.card, borderBottomLeftRadius: 4, borderWidth: 1, borderColor: COLORS.border },
  bubbleTextMine: { color: '#fff', fontSize: 14 },
  bubbleTextTheirs: { color: COLORS.text, fontSize: 14 },
  msgTime: { fontSize: 10, color: COLORS.faint, marginTop: 3 },

  quickRow: { paddingHorizontal: 12, paddingVertical: 6, backgroundColor: COLORS.card, borderTopWidth: 1, borderColor: COLORS.border },
  quickChip: { backgroundColor: COLORS.brandTint, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999, marginRight: 8 },
  quickChipText: { fontSize: 12, fontWeight: '600', color: COLORS.brandDark },
  inputBar: { flexDirection: 'row', alignItems: 'center', padding: 12, backgroundColor: COLORS.card, gap: 10 },
  input: { flex: 1, backgroundColor: COLORS.bg, borderRadius: 999, paddingHorizontal: 16, paddingVertical: 10, fontSize: 14, color: COLORS.text },
  sendBtn: { width: 42, height: 42, borderRadius: 21, backgroundColor: COLORS.brand, alignItems: 'center', justifyContent: 'center' },

  emptyBox: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 8 },
  emptyText: { fontSize: 14, color: COLORS.muted, textAlign: 'center' },
  modalBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.3)', justifyContent: 'flex-start', alignItems: 'flex-end', paddingTop: 70, paddingRight: 16 },
  menuCard: { backgroundColor: COLORS.card, borderRadius: 14, width: 220, borderWidth: 1, borderColor: COLORS.border, overflow: 'hidden' },
  menuItem: { paddingHorizontal: 16, paddingVertical: 13, borderBottomWidth: 1, borderColor: COLORS.border },
  menuText: { fontSize: 14, fontWeight: '600', color: COLORS.text },
  toast: { position: 'absolute', bottom: 24, alignSelf: 'center', backgroundColor: COLORS.text, paddingHorizontal: 16, paddingVertical: 10, borderRadius: 999 },
  toastText: { color: '#fff', fontSize: 13, fontWeight: '600' },
});