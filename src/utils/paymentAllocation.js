// Payment period selection shared by the input UI and its tests.
// An arrear is an unpaid obligation in a year before the current WIB year.
export function getBillingYear(now = new Date()) {
  return Number(new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    timeZone: "Asia/Jakarta",
  }).format(now));
}

function comparePeriods(a, b) {
  return Number(a.year) - Number(b.year)
    || (Number(a.month_index) || 0) - (Number(b.month_index) || 0)
    || (Number(a.installment_number) || 0) - (Number(b.installment_number) || 0)
    || String(a.id).localeCompare(String(b.id), "en", { numeric: true });
}

export function planPaymentAllocation(obligations, eventKey, currentYear) {
  if (!Array.isArray(obligations) || !["ipl", "thr"].includes(eventKey)
      || !Number.isInteger(currentYear)) {
    throw new Error("Invalid payment allocation data.");
  }

  const unpaid = obligations
    .filter((o) => o.event?.key === eventKey && o.status === false)
    .map((o) => {
      const year = Number(o.year);
      const month = o.month_index == null ? null : Number(o.month_index);
      if (o.id == null || o.event_id == null || !Number.isInteger(year) || year < 1900
          || (eventKey === "ipl" && (!Number.isInteger(month) || month < 1 || month > 12))
          || (eventKey === "thr" && month !== null && (!Number.isInteger(month) || month < 1 || month > 12))) {
        throw new Error("An unpaid obligation has an invalid period. Please contact the administrator.");
      }
      return { ...o, year, month_index: month };
    })
    .sort(comparePeriods);

  const arrears = unpaid.filter((o) => o.year < currentYear);
  const current = unpaid.find((o) => o.year === currentYear) || null;
  // Preserve the existing option to pay IPL ahead if all older/current IPL is paid.
  // THR is yearly and should not silently be assigned to a future year.
  const future = eventKey === "ipl"
    ? unpaid.find((o) => o.year > currentYear) || null
    : null;
  return {
    currentYear,
    current,
    oldest: arrears[0] || null,
    arrearsCount: arrears.length,
    requiresChoice: arrears.length > 0,
    defaultTarget: arrears.length ? null : current || future,
    defaultScope: arrears.length ? null : current ? "current_year" : future ? "next_available" : null,
  };
}

export function targetForScope(plan, scope) {
  if (scope === "current_year") return plan.current;
  if (scope === "oldest_outstanding") return plan.oldest;
  if (scope === "next_available" && !plan.requiresChoice && plan.defaultScope === scope) {
    return plan.defaultTarget;
  }
  return null;
}

export function samePaymentPeriod(a, b) {
  return Boolean(a && b
    && String(a.id) === String(b.id)
    && String(a.event_id) === String(b.event_id)
    && Number(a.year) === Number(b.year)
    && (a.month_index == null ? null : Number(a.month_index)) === (b.month_index == null ? null : Number(b.month_index))
    && (a.installment_number == null ? null : Number(a.installment_number)) === (b.installment_number == null ? null : Number(b.installment_number)));
}

export function getObligationAmount(obligation, unitCategory) {
  if (!obligation) throw new Error("No payment period selected.");
  // Legacy IPL obligations can have no stored amount. Use the existing unit rates only then.
  const amount = obligation.amount == null
    ? (unitCategory === "Ruko" ? 250000 : 170000)
    : Number(obligation.amount);
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error("Invalid obligation amount. Please contact the administrator.");
  }
  return amount;
}

export function formatPaymentPeriod(obligation, eventKey) {
  if (!obligation) return "No unpaid bill";
  if (eventKey === "thr") return `THR ${obligation.year}`;
  const month = new Intl.DateTimeFormat("en-US", {
    month: "long", timeZone: "UTC",
  }).format(new Date(Date.UTC(2000, obligation.month_index - 1, 1)));
  return `${month} ${obligation.year}`;
}

export function formatRupiah(amount) {
  return "Rp " + new Intl.NumberFormat("id-ID").format(amount);
}

export function checkAllocationAmount(amount, obligation, unitCategory) {
  const expected = getObligationAmount(obligation, unitCategory);
  if (!Number.isSafeInteger(amount) || amount !== expected) {
    throw new Error(`This payment covers one bill of ${formatRupiah(expected)}. Adjust the amount before saving.`);
  }
  return expected;
}

// Separate the conditional database write from the view so it can be tested
// without a live Supabase project. The ledger insert is still a separate call.
export async function markSelectedObligation(client, paymentData) {
  const { obligation_id, expected, amount } = paymentData;
  if (obligation_id == null || !expected?.unit_id || expected.event_id == null || expected.year == null) {
    throw new Error("Missing selected payment period.");
  }
  const { data: obligation, error: readError } = await client
    .from("payment_obligations")
    .select("id, unit_id, event_id, year, month_index, installment_number, amount, status, unit:units(category)")
    .eq("id", obligation_id)
    .single();
  if (readError || !obligation) throw new Error("Could not verify the selected obligation. No update was requested.");
  if (obligation.unit_id !== expected.unit_id
      || !samePaymentPeriod(obligation, { ...expected, id: obligation_id })
      || obligation.status !== false) {
    throw new Error("The selected obligation has changed or is already paid. Reload before recording any payment.");
  }
  checkAllocationAmount(amount, obligation, obligation.unit?.category);
  let query = client.from("payment_obligations")
    .update({ status: true, updated_at: new Date().toISOString() })
    .eq("id", obligation_id)
    .eq("unit_id", expected.unit_id)
    .eq("event_id", expected.event_id)
    .eq("year", expected.year)
    .eq("status", false);
  // Protect NULL periods/amounts and values changed between read and write.
  for (const field of ["month_index", "installment_number", "amount"]) {
    query = obligation[field] == null
      ? query.is(field, null)
      : query.eq(field, obligation[field]);
  }
  const { data: updated, error: updateError } = await query.select("id, status, updated_at");
  if (updateError) {
    throw new Error("Could not confirm the obligation update. Check the tracker and ledger before retrying.");
  }
  if (updated?.length !== 1 || updated[0].status !== true) {
    throw new Error("The selected obligation changed before saving. No deposit was recorded; reload the tracker.");
  }
  return { success: true, data: updated[0] };
}
