/**
 * Notification Service
 * Manages aggregated feeds from Bulletins, Transactions, and Payments
 * and handles Supabase Realtime subscriptions.
 */

import { supabase, getCurrentSession } from './supabaseClient.js';

/**
 * Normalizes different database rows into a standard Notification object.
 */
function normalizeNotification(row, type) {
  let notif = {
    id: `${type}_${row.id}`,
    original_id: row.id,
    type: type, // 'bulletin', 'expense', 'payment'
    date: row.created_at || row.transaction_date || row.payment_date || new Date().toISOString(),
    isNew: true
  };

  if (type === 'bulletin') {
    notif.title = 'New Bulletin: ' + row.title;
    notif.description = row.category || 'A new announcement has been posted.';
    notif.icon = 'newspaper';
    notif.color = 'text-primary bg-primary/10';
  } else if (type === 'expense') {
    notif.title = 'New Kas Activity';
    const amt = new Intl.NumberFormat('id-ID').format(Math.abs(row.amount));
    notif.description = row.type === 'deposit' 
      ? `Deposit recorded: Rp${amt}` 
      : `Expense recorded: Rp${amt} (${row.description || 'N/A'})`;
    notif.icon = row.type === 'deposit' ? 'south_west' : 'north_east';
    notif.color = row.type === 'deposit' ? 'text-emerald-500 bg-emerald-500/10' : 'text-amber-500 bg-amber-500/10';
  } else if (type === 'payment') {
    notif.title = 'Payment Received';
    const amt = new Intl.NumberFormat('id-ID').format(row.amount);
    notif.description = `A payment of Rp${amt} was recorded.`;
    notif.icon = 'receipt_long';
    notif.color = 'text-emerald-500 bg-emerald-500/10';
  }

  // Only unit-linked income/payment notifications carry a unit identity.
  if (type === 'payment' || (type === 'expense' && row.type === 'deposit')) {
    notif.unitId = row.unit_id;
    // Older ledger rows may already contain a readable unit code.
    if (type === 'expense') {
      notif.unitCode = row.description?.match(/(?:^| - )Unit\s+([\w-]+)(?:\s+-\s+|$)/i)?.[1];
    }
  }

  return notif;
}

const isAdminSession = session => session.type === 'admin' || session.type === 'superadmin';
const sameId = (left, right) => left != null && right != null && String(left) === String(right);
const currentSessionMatches = session => {
  const current = getCurrentSession();
  return current.type === session.type && (current.id === session.id || sameId(current.id, session.id));
};

function unitLabel(code, name) {
  const parts = [];
  if (code && String(code).trim()) parts.push(`Unit ${String(code).trim()}`);
  if (name && String(name).trim()) parts.push(String(name).trim());
  return parts.join(' — ');
}

/**
 * Enrich only notifications already visible to the current role. A resident
 * must never request another unit's identity, including during a role change.
 * Failed/missing lookups preserve the original payment notification.
 */
async function enrichUnitLabels(notifications, session) {
  if (!currentSessionMatches(session)) return [];
  const admin = isAdminSession(session);
  const visible = notifications.filter(n =>
    n.type === 'bulletin' || admin ||
    (n.type === 'payment' && sameId(n.unitId, session.id))
  );
  const ids = [...new Set(visible.map(n => n.unitId).filter(id => id != null))];
  const units = new Map();
  if (ids.length) {
    try {
      // Select display fields only; never request PINs or other unit details.
      const { data, error } = await supabase.from('units').select('id, code, name').in('id', ids);
      if (!error && data) {
        for (const unit of data) units.set(String(unit.id), unit);
      }
    } catch {
      // A failed identity lookup must not suppress or change a payment event.
    }
  }

  return visible.map(n => {
    if (n.unitId == null && !n.unitCode) return n;
    const unit = n.unitId != null ? units.get(String(n.unitId)) : undefined;
    const ownUnit = !admin && sameId(n.unitId, session.id);
    const code = unit?.code || (ownUnit ? session.unitCode : n.unitCode);
    const name = unit ? unit.name : (ownUnit ? session.displayName : undefined);
    return { ...n, unitLabel: unitLabel(code, name) };
  });
}

/**
 * Fetch the last 7 days of relevant data to build the initial feed list
 */
export async function fetchInitialNotifications() {
  const session = getCurrentSession();
  const isAdmin = isAdminSession(session);
  const unitId = session.id;

  let allNotifs = [];
  
  // 7 days ago limit for feed
  const dateLimit = new Date();
  dateLimit.setDate(dateLimit.getDate() - 7);
  const isoLimit = dateLimit.toISOString();

  try {
    // 1. Fetch Bulletins (For everyone)
    let bQuery = supabase.from('bulletins').select('*').gte('created_at', isoLimit);
    if (!isAdmin) bQuery = bQuery.eq('is_published', true);
    
    const { data: bData, error: bErr } = await bQuery;
    if (bErr) console.error("Bulletin err:", bErr);
    if (bData) {
      allNotifs.push(...bData.map(b => normalizeNotification(b, 'bulletin')));
    }

    // 2. Fetch specific to roles
    if (isAdmin) {
      // Admins see all kas transactions
      const { data: tData, error: tErr } = await supabase.from('transactions').select('*').gte('transaction_date', isoLimit);
      if (tErr) console.error("Transactions err:", tErr);
      if (tData) {
        allNotifs.push(...tData.map(t => normalizeNotification(t, 'expense')));
      }
      // Admins see all payments globally
      const { data: pData, error: pErr } = await supabase.from('payment_transactions').select('*').gte('created_at', isoLimit);
      if (pErr) console.error("Payment err:", pErr);
      if (pData) {
        allNotifs.push(...pData.map(p => normalizeNotification(p, 'payment')));
      }
    } else {
      // Residents only see their own unit's payments
      if (unitId) {
        const { data: pData, error: pErr } = await supabase.from('payment_transactions').select('*').eq('unit_id', unitId).gte('created_at', isoLimit);
        if (pErr) console.error("Payment err:", pErr);
        if (pData) {
          allNotifs.push(...pData.map(p => normalizeNotification(p, 'payment')));
        }
      }
    }

    // Sort by newest first
    allNotifs.sort((a, b) => new Date(b.date) - new Date(a.date));
    
    // Top 20 max to avoid clutter
    const enriched = await enrichUnitLabels(allNotifs.slice(0, 20), session);
    return { success: true, data: currentSessionMatches(session) ? enriched : [] };
  } catch (error) {
    console.error("Error fetching initial notifications:", error);
    return { success: false, error: error.message };
  }
}

let activeChannel = null;

/**
 * Subscribe to realtime Postgres changes to instantly push pop-ups on screen.
 * NOTE: Ensure that 'Replication' is enabled on 'bulletins', 'transactions', and 'payment_transactions' in the Supabase Dashboard.
 */
export function subscribeToRealtimeNotifications(onNewEvent) {
  const session = getCurrentSession();
  const isAdmin = isAdminSession(session);
  const unitId = session.id;

  // Cleanup existing channel if re-subscribing
  if (activeChannel) {
    supabase.removeChannel(activeChannel);
  }

  const channel = supabase.channel('notification-feed');
  activeChannel = channel;

  const emit = async (row, type) => {
    if (activeChannel !== channel || !currentSessionMatches(session)) return;
    const [notification] = await enrichUnitLabels([normalizeNotification(row, type)], session);
    // An asynchronous lookup may complete after logout or impersonation.
    if (notification && activeChannel === channel && currentSessionMatches(session)) {
      onNewEvent(notification);
    }
  };

  // Listen for new bulletins
  channel.on(
    'postgres_changes',
    { event: 'INSERT', schema: 'public', table: 'bulletins' },
    (payload) => {
      // If resident, enforce is_published check
      if (!isAdmin && !payload.new.is_published) return;
      void emit(payload.new, 'bulletin');
    }
  );

  // Admins listen to kas transactions
  if (isAdmin) {
    channel.on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'transactions' },
      (payload) => {
        void emit(payload.new, 'expense');
      }
    );
  }

  // Residents subscribe to their own unit and also check the payload locally.
  if (isAdmin || unitId != null) {
    const paymentFilter = { event: 'INSERT', schema: 'public', table: 'payment_transactions' };
    if (!isAdmin) paymentFilter.filter = `unit_id=eq.${unitId}`;
    channel.on(
      'postgres_changes',
      paymentFilter,
      (payload) => {
        if (isAdmin || sameId(payload.new.unit_id, unitId)) {
          void emit(payload.new, 'payment');
        }
      }
    );
  }

  channel.subscribe();

  return () => {
    supabase.removeChannel(channel);
    if (activeChannel === channel) activeChannel = null;
  };
}
