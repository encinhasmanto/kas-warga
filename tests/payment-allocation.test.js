import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getBillingYear, planPaymentAllocation, targetForScope, samePaymentPeriod,
  getObligationAmount, checkAllocationAmount, formatPaymentPeriod, markSelectedObligation,
} from '../src/utils/paymentAllocation.js';

function bill(year, month, key = 'ipl', overrides = {}) {
  return {
    id: (key === 'ipl' ? 2000000 : 1000000) + year * 100 + (month || 0),
    unit_id: 'test-unit', year, month_index: month,
    event_id: key === 'ipl' ? 2 : 1, event: { key },
    installment_number: null, status: false, amount: 170000,
    ...overrides,
  };
}

const b1 = [
  ...[7, 8, 9, 10, 11, 12].map(m => bill(2024, m)),
  ...Array.from({ length: 12 }, (_, i) => bill(2025, i + 1)),
  ...Array.from({ length: 12 }, (_, i) => bill(2026, i + 1, 'ipl', { status: i < 11 })),
  bill(2024, 4, 'thr'), bill(2025, 3, 'thr'),
  bill(2026, 3, 'thr', { status: true }),
].reverse();

test('B1 IPL: oldest 2026 is December; oldest overall is July 2024', () => {
  const plan = planPaymentAllocation(b1, 'ipl', 2026);
  assert.equal(plan.arrearsCount, 18);
  assert.equal(plan.requiresChoice, true);
  assert.equal(plan.defaultTarget, null);
  assert.equal(formatPaymentPeriod(targetForScope(plan, 'current_year'), 'ipl'), 'December 2026');
  assert.equal(formatPaymentPeriod(targetForScope(plan, 'oldest_outstanding'), 'ipl'), 'July 2024');
});
test('B1 THR: 2026 paid, current year unavailable; oldest arrear 2024', () => {
  const plan = planPaymentAllocation(b1, 'thr', 2026);
  assert.equal(plan.requiresChoice, true);
  assert.equal(plan.arrearsCount, 2);
  assert.equal(targetForScope(plan, 'current_year'), null);
  assert.equal(formatPaymentPeriod(targetForScope(plan, 'oldest_outstanding'), 'thr'), 'THR 2024');
});
test('no arrears: old paid rows and other categories do not trigger choice', () => {
  const plan = planPaymentAllocation([
    bill(2024, 1, 'ipl', { status: true }), bill(2025, 3, 'thr'),
    bill(2026, 8), bill(2026, 3), bill(2027, 1),
  ], 'ipl', 2026);
  assert.equal(plan.requiresChoice, false);
  assert.equal(plan.defaultScope, 'current_year');
  assert.equal(plan.defaultTarget.month_index, 3);
});
test('IPL prepayment remains possible when all earlier bills are paid', () => {
  const plan = planPaymentAllocation([bill(2026, 1, 'ipl', { status: true }), bill(2027, 2)], 'ipl', 2026);
  assert.equal(plan.defaultScope, 'next_available');
  assert.equal(targetForScope(plan, 'next_available').year, 2027);
});
test('THR does not silently prepay a future year', () => {
  const plan = planPaymentAllocation([bill(2026, 3, 'thr', { status: true }), bill(2027, 3, 'thr')], 'thr', 2026);
  assert.equal(plan.defaultTarget, null);
  assert.equal(plan.requiresChoice, false);
});
test('no unpaid obligations: no target', () => {
  assert.equal(planPaymentAllocation([], 'ipl', 2026).defaultTarget, null);
});
test('after other admin pays oldest bill, original target is stale', () => {
  const original = planPaymentAllocation(b1, 'ipl', 2026).oldest;
  const updated = b1.map(row => row.id === original.id ? { ...row, status: true } : row);
  const next = planPaymentAllocation(updated, 'ipl', 2026).oldest;
  assert.equal(next.month_index, 8);
  assert.equal(samePaymentPeriod(original, next), false);
  assert.equal(samePaymentPeriod(original, { ...original, year: 2025 }), false);
});
test('sorting does not change source data; tie-break by installment then id', () => {
  const list = [
    bill(2026, 2, 'ipl', { id: 4, installment_number: 2 }),
    bill(2026, 2, 'ipl', { id: 3, installment_number: 1 }),
    bill(2026, 2, 'ipl', { id: 2, installment_number: 1 }),
  ];
  const before = JSON.stringify(list);
  assert.equal(planPaymentAllocation(list, 'ipl', 2026).defaultTarget.id, 2);
  assert.equal(JSON.stringify(list), before);
});
test('invalid period fails instead of assigning the wrong month', () => {
  assert.throws(() => planPaymentAllocation([bill(2026, 13)], 'ipl', 2026), /invalid period/);
});
test('current year follows Asia/Jakarta, including New Year boundary', () => {
  assert.equal(getBillingYear(new Date('2026-12-31T16:59:59Z')), 2026);
  assert.equal(getBillingYear(new Date('2026-12-31T17:00:00Z')), 2027);
});
test('one bill requires exact amount; legacy NULL amount uses unit rate', () => {
  const target = bill(2026, 12, 'ipl', { amount: null });
  assert.equal(getObligationAmount(target, 'Rumah'), 170000);
  assert.equal(getObligationAmount(target, 'Ruko'), 250000);
  assert.equal(checkAllocationAmount(170000, target, 'Rumah'), 170000);
  assert.throws(() => checkAllocationAmount(340000, target, 'Rumah'), /one bill/);
  assert.throws(() => checkAllocationAmount(100000, target, 'Rumah'), /one bill/);
  assert.throws(() => getObligationAmount({ amount: -1 }, 'Rumah'), /Invalid obligation amount/);
  assert.equal(getObligationAmount({ amount: '200000' }, 'Ruko'), 200000);
});

function mockClient(row, updateRows = [{ id: row.id, status: true }]) {
  const calls = [];
  const client = {
    from(table) {
      calls.push(['from', table]);
      let writing = false;
      return {
        select(columns) {
          calls.push(['select', columns]);
          return writing ? Promise.resolve({ data: updateRows, error: null }) : this;
        },
        eq(key, value) { calls.push(['eq', key, value]); return this; },
        is(key, value) { calls.push(['is', key, value]); return this; },
        single() { return Promise.resolve({ data: row, error: null }); },
        update(values) { writing = true; calls.push(['update', values]); return this; },
      };
    },
  };
  return { client, calls };
}
const target = { ...bill(2024, 7), unit: { category: 'Rumah' } };
const input = { obligation_id: target.id, expected: { ...target }, amount: 170000 };

test('conditional write guards exact unit, event, period, amount and unpaid state', async () => {
  const { client, calls } = mockClient(target);
  assert.equal((await markSelectedObligation(client, input)).success, true);
  const index = calls.findIndex(c => c[0] === 'update');
  assert.equal(calls[index][1].status, true);
  assert.ok(Number.isFinite(Date.parse(calls[index][1].updated_at)));
  const guards = calls.slice(index + 1);
  for (const guard of [
    ['eq', 'id', target.id], ['eq', 'unit_id', target.unit_id],
    ['eq', 'event_id', 2], ['eq', 'year', 2024], ['eq', 'status', false],
    ['eq', 'month_index', 7], ['is', 'installment_number', null], ['eq', 'amount', 170000],
  ]) assert.ok(guards.some(c => JSON.stringify(c) === JSON.stringify(guard)), JSON.stringify(guard));
});
test('already paid or wrong unit prevents every update', async () => {
  for (const row of [{ ...target, status: true }, { ...target, unit_id: 'other-unit' }, { ...target, year: 2025 }]) {
    const { client, calls } = mockClient(row);
    await assert.rejects(markSelectedObligation(client, input), /changed or is already paid/);
    assert.equal(calls.some(c => c[0] === 'update'), false);
  }
});
test('changed amount prevents update', async () => {
  const { client, calls } = mockClient({ ...target, amount: 250000 });
  await assert.rejects(markSelectedObligation(client, input), /one bill/);
  assert.equal(calls.some(c => c[0] === 'update'), false);
});
test('concurrent losing update cannot report success', async () => {
  const { client } = mockClient(target, []);
  await assert.rejects(markSelectedObligation(client, input), /changed before saving/);
});
test('THR nullable month and legacy NULL amount are guarded', async () => {
  const row = { ...bill(2024, null, 'thr', { amount: null }), unit: { category: 'Rumah' } };
  const { client, calls } = mockClient(row);
  assert.equal((await markSelectedObligation(client, { obligation_id: row.id, expected: row, amount: 170000 })).success, true);
  for (const field of ['month_index','amount']) {
    assert.ok(calls.some(c => c[0] === 'is' && c[1] === field && c[2] === null));
  }
});
