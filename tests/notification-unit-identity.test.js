import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const serviceSource = await readFile(new URL('../src/services/notificationService.js', import.meta.url), 'utf8');
const units = [
  { id: 'house', code: 'B1', name: 'Resident Fixture' },
  { id: 'shop', code: 'R1', name: 'Business Fixture' }
];
const admin = { type: 'admin', id: 'admin-1' };
const resident = { type: 'resident', id: 'house', unitCode: 'B1', displayName: 'Resident Fixture' };
const payment = (id, unit_id) => ({ id, unit_id, amount: 350000, created_at: '2026-12-21T03:00:00Z' });
const deposit = (id, unit_id, description = 'IPL Payment - Unit R1') =>
  ({ id, unit_id, description, type: 'deposit', amount: 250000, transaction_date: '2026-12-21T03:00:00Z' });

async function harness({ session = admin, rows = {}, lookupError = false, lookupDelay = null } = {}) {
  const state = { session, rows, lookupError, lookupDelay, queries: [], channels: [], removed: [] };
  const supabase = {
    from(table) {
      const call = { table, columns: null, filters: [] };
      state.queries.push(call);
      const query = {
        select(columns) { call.columns = columns; return query; },
        eq(column, value) { call.filters.push(['eq', column, value]); return query; },
        gte(column, value) { call.filters.push(['gte', column, value]); return query; },
        in(column, values) { call.filters.push(['in', column, [...values]]); return query; },
        then(resolve, reject) {
          return (async () => {
            if (table === 'units') {
              if (state.lookupDelay) await state.lookupDelay;
              if (state.lookupError) throw new Error('fixture lookup unavailable');
              return { data: units, error: null };
            }
            // Deliberately return supplied rows even if a filter was specified.
            // This verifies the client never enriches another unit's notification.
            return { data: state.rows[table] || [], error: null };
          })().then(resolve, reject);
        }
      };
      return query;
    },
    channel() {
      const channel = {
        handlers: [],
        on(kind, filter, callback) { this.handlers.push({ kind, filter, callback }); return this; },
        subscribe() { return this; }
      };
      state.channels.push(channel);
      return channel;
    },
    removeChannel(channel) { state.removed.push(channel); }
  };
  const fixture = await mkdtemp(join(tmpdir(), 'ptth-notif-'));
  const key = 'ptthNotificationFixture_' + fixture.split('/').pop();
  globalThis[key] = { supabase, getCurrentSession: () => ({ ...state.session }) };
  try {
    await writeFile(join(fixture, 'package.json'), '{"type":"module"}');
    await writeFile(join(fixture, 'supabaseClient.js'),
      'const fixture = globalThis[' + JSON.stringify(key) + ']; export const { supabase, getCurrentSession } = fixture;');
    await writeFile(join(fixture, 'notificationService.js'), serviceSource);
    const service = await import(pathToFileURL(join(fixture, 'notificationService.js')).href);
    return { state, service };
  } finally {
    delete globalThis[key];
    await rm(fixture, { recursive: true, force: true });
  }
}

function trigger(state, table, row) {
  const handler = state.channels.at(-1).handlers.find(h => h.filter.table === table);
  assert.ok(handler, 'expected channel for ' + table);
  handler.callback({ new: row });
}
const settle = () => new Promise(resolve => setImmediate(resolve));
const lookupQueries = state => state.queries.filter(q => q.table === 'units');

test('admin initial feed enriches house/ruko, preserves amount and unrelated notices', async () => {
  const { state, service } = await harness({ rows: {
    payment_transactions: [payment('p1','house')],
    transactions: [deposit('d1','shop'), { id: 'w1', type:'withdrawal', amount:10000, unit_id:'shop', description:'Maintenance' }],
    bulletins: [{ id: 'b1', title:'Fixture', category:'Announcement' }]
  } });
  const result = await service.fetchInitialNotifications();
  assert.equal(result.success, true);
  const find = id => result.data.find(n=>n.original_id===id);
  assert.equal(find('p1').unitLabel, 'Unit B1 — Resident Fixture');
  assert.match(find('p1').description, /350\.000/);
  assert.equal(find('d1').unitLabel, 'Unit R1 — Business Fixture');
  assert.match(find('d1').description, /250\.000/);
  assert.equal(find('w1').unitLabel, undefined);
  assert.match(find('w1').description, /Maintenance/);
  assert.equal(find('b1').unitLabel, undefined);
  assert.equal(lookupQueries(state).length, 1);
  assert.equal(lookupQueries(state)[0].columns, 'id, code, name');
  assert.deepEqual(new Set(lookupQueries(state)[0].filters[0][2]), new Set(['house','shop']));
});

test('resident initial feed never enriches another unit even with unfiltered fixture rows', async () => {
  const { state, service } = await harness({ session:resident, rows:{ payment_transactions:[payment('own','house'),payment('other','shop')] } });
  const result = await service.fetchInitialNotifications();
  assert.deepEqual(result.data.map(n=>n.original_id), ['own']);
  assert.equal(result.data[0].unitLabel, 'Unit B1 — Resident Fixture');
  assert.deepEqual(lookupQueries(state)[0].filters[0], ['in','id',['house']]);
  assert.ok(state.queries.find(q=>q.table==='payment_transactions').filters.some(f=>f[0]==='eq' && f[1]==='unit_id' && f[2]==='house'));
  assert.equal(state.queries.some(q=>q.table==='transactions'), false);
});

test('resident realtime filters own unit and ignores other payments before name query', async () => {
  const { state, service } = await harness({session:resident});
  const events = [];
  const cleanup = service.subscribeToRealtimeNotifications(n=>events.push(n));
  const h = state.channels[0].handlers.find(h=>h.filter.table==='payment_transactions');
  assert.equal(h.filter.filter, 'unit_id=eq.house');
  assert.equal(state.channels[0].handlers.some(h=>h.filter.table==='transactions'), false);
  trigger(state,'payment_transactions',payment('other','shop'));
  await settle();
  assert.equal(events.length,0);
  assert.equal(lookupQueries(state).length,0);
  trigger(state,'payment_transactions',payment('own','house'));
  await settle();
  assert.equal(events[0].unitLabel, 'Unit B1 — Resident Fixture');
  assert.match(events[0].description, /350\.000/);
  cleanup();
});

test('admin realtime deposit and legacy payment contain correct identity and amount', async () => {
  const { state, service } = await harness();
  const events=[];
  const cleanup=service.subscribeToRealtimeNotifications(n=>events.push(n));
  trigger(state,'transactions',deposit('d','shop'));
  trigger(state,'payment_transactions',payment('p','house'));
  await settle();
  assert.equal(events.find(n=>n.original_id==='d').unitLabel,'Unit R1 — Business Fixture');
  assert.match(events.find(n=>n.original_id==='d').description,/250\.000/);
  assert.equal(events.find(n=>n.original_id==='p').unitLabel,'Unit B1 — Resident Fixture');
  assert.match(events.find(n=>n.original_id==='p').description,/350\.000/);
  cleanup();
});

test('lookup failure leaves admin deposit code and amount visible', async () => {
  const {state,service}=await harness({lookupError:true});
  const events=[];
  const cleanup=service.subscribeToRealtimeNotifications(n=>events.push(n));
  trigger(state,'transactions',deposit('d','shop'));
  await settle();
  assert.equal(events[0].unitLabel,'Unit R1');
  assert.match(events[0].description,/250\.000/);
  cleanup();
});

test('lookup failure uses resident own session identity only', async () => {
  const {state,service}=await harness({session:resident,lookupError:true});
  const events=[];
  const cleanup=service.subscribeToRealtimeNotifications(n=>events.push(n));
  trigger(state,'payment_transactions',payment('p','house'));
  await settle();
  assert.equal(events[0].unitLabel,'Unit B1 — Resident Fixture');
  cleanup();
});

test('withdrawal and unlinked deposit do not request identity', async () => {
  const {state,service}=await harness();
  const events=[];
  const cleanup=service.subscribeToRealtimeNotifications(n=>events.push(n));
  trigger(state,'transactions',{id:'w',type:'withdrawal',amount:10000,unit_id:'shop',description:'Maintenance'});
  trigger(state,'transactions',deposit('u',null,'Other community income'));
  await settle();
  assert.equal(lookupQueries(state).length,0);
  assert.equal(events.length,2);
  assert.ok(events.every(n=>!n.unitLabel));
  cleanup();
});

test('role change during name lookup discards stale admin realtime event', async () => {
  let release;
  const lookupDelay = new Promise(resolve=>{release=resolve;});
  const {state,service}=await harness({lookupDelay});
  const events=[];
  const cleanup=service.subscribeToRealtimeNotifications(n=>events.push(n));
  trigger(state,'transactions',deposit('d','shop'));
  await settle();
  assert.equal(lookupQueries(state).length,1);
  state.session=resident;
  release();
  await settle();
  assert.equal(events.length,0);
  cleanup();
});

test('cleanup prevents pending event and old cleanup does not remove replacement channel', async () => {
  let release;
  const lookupDelay=new Promise(resolve=>{release=resolve;});
  const {state,service}=await harness({lookupDelay});
  const events=[];
  const cleanup1=service.subscribeToRealtimeNotifications(n=>events.push(n));
  trigger(state,'transactions',deposit('d','shop'));
  await settle();
  const cleanup2=service.subscribeToRealtimeNotifications(n=>events.push(n));
  cleanup1();
  release();
  await settle();
  assert.equal(events.length,0);
  trigger(state,'payment_transactions',payment('new','house'));
  await settle();
  assert.equal(events.length,1);
  cleanup2();
});

test('resident published bulletin is unaffected and unpublished bulletin is ignored', async () => {
  const {state,service}=await harness({session:resident});
  const events=[];
  const cleanup=service.subscribeToRealtimeNotifications(n=>events.push(n));
  trigger(state,'bulletins',{id:'hidden',title:'Hidden',is_published:false});
  trigger(state,'bulletins',{id:'visible',title:'Published bulletin',is_published:true});
  await settle();
  assert.equal(events.length,1);
  assert.equal(events[0].title,'New Bulletin: Published bulletin');
  assert.equal(lookupQueries(state).length,0);
  cleanup();
});

test('missing unit record does not suppress admin payment', async () => {
  const {state,service}=await harness();
  const events=[];
  const cleanup=service.subscribeToRealtimeNotifications(n=>events.push(n));
  trigger(state,'payment_transactions',payment('p','missing'));
  await settle();
  assert.equal(events.length,1);
  assert.equal(events[0].unitLabel,'');
  assert.match(events[0].description,/350\.000/);
  cleanup();
});
