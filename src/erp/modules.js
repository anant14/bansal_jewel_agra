'use strict';

/**
 * Declarative definitions for every simple ERP screen. router.js turns each
 * into a list (with search, filters and totals), an add/edit form, and a
 * cancel action — so a new column is one line here, not a new page.
 *
 * Field types: text, textarea, number, int, date, select, party.
 * A `party` field stores an erp_parties id, filtered to `kinds`.
 */

const PARTY_KINDS = [
  { value: 'vendor', label: 'Vendor' },
  { value: 'karigar', label: 'Karigar' },
  { value: 'salesman', label: 'Salesman' },
  { value: 'staff', label: 'Staff' },
  { value: 'customer', label: 'Lead (customer / retailer)' },
  { value: 'tenant', label: 'Tenant' },
  { value: 'other', label: 'Other' },
];

const ORDER_CATEGORIES = ['Chain', 'Ring', 'Tops', 'Jhumki', 'Set', 'Pendal', 'MS Pendal', 'Other'].map((c) => ({ value: c, label: c }));
// Weight × quantity, when the weight is a plain number (not a range).
const orderTotal = (r) => (r.weight !== null && r.weight !== '' && Number.isFinite(Number(r.weight)) ? Number(r.weight) * (r.quantity || 1) : null);

const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const fine = (weight, purity) => (num(weight) !== null && num(purity) !== null ? (num(weight) * num(purity)) / 100 : null);

/**
 * Daily Activity: one register for everything that happens in the shop.
 * `dir` decides the metal balance kept with each person (out = metal is now
 * with them, in = it came back); purchases, sales and payments don't touch it.
 * `metal: true` means the entry is about metal, so weight is required.
 */
const ACTIVITIES = [
  { value: 'issue', label: 'Issued to karigar', dir: 'out', metal: true },
  { value: 'receive', label: 'Received from karigar', dir: 'in', metal: true },
  { value: 'buy_metal', label: 'Bought metal (bullion / old gold)', metal: true },
  { value: 'client_deal', label: 'Bought for a client', metal: true },
  { value: 'sale', label: 'Sold to customer', metal: true },
  { value: 'sell_metal', label: 'Sold / sent metal', metal: true },
  { value: 'money_in', label: 'Payment received' },
  { value: 'money_out', label: 'Payment made' },
  { value: 'expense', label: 'Shop expense' },
  { value: 'other', label: 'Other' },
];
const activityByValue = Object.fromEntries(ACTIVITIES.map((a) => [a.value, a]));
const METAL_ACTS = ACTIVITIES.filter((a) => a.metal).map((a) => a.value);
const RATE_UNITS = [
  { value: '10g', label: 'per 10 g', per: (r) => num(r.weight) / 10 },
  { value: 'g', label: 'per gram', per: (r) => num(r.weight) },
  { value: 'kg', label: 'per kg', per: (r) => num(r.weight) / 1000 },
  { value: 'pc', label: 'per piece', per: (r) => num(r.quantity) },
];
const PAY_MODES = [
  { value: 'cash', label: 'Cash' },
  { value: 'bank', label: 'Bank / NEFT / RTGS' },
  { value: 'upi', label: 'UPI' },
  { value: 'cheque', label: 'Cheque' },
  { value: 'credit', label: 'On credit (to be paid)' },
  { value: 'metal', label: 'Against metal' },
];
const rateText = (rate, unit) => (num(rate) === null ? '' : `${Number(rate).toLocaleString('en-IN', { maximumFractionDigits: 2 })}${unit ? ` /${unit}` : ''}`);
const sumBy = (rows, acts, key) => rows.filter((r) => acts.includes(r.activity)).reduce((a, r) => a + (num(r[key]) || 0), 0);
const margin = (r) => (r.activity === 'client_deal' && num(r.sale_amount) !== null && num(r.amount) !== null ? num(r.sale_amount) - num(r.amount) : null);

const MODULES = [
  {
    key: 'daily',
    title: 'Daily Activity',
    singular: 'entry',
    table: 'erp_metal_moves',
    intro: 'Everything that happens in the day: metal given to or received from karigars, metal bought, purchases made for a client (with the rate you sold at), sales, payments and expenses. Metal balances with each karigar are worked out automatically.',
    orderBy: 'move_date DESC, id DESC',
    dateField: 'move_date',
    fields: [
      { name: 'move_date', label: 'Date', type: 'date', required: true },
      { name: 'activity', label: 'What happened', type: 'select', required: true, options: ACTIVITIES },
      { name: 'party_id', label: 'Karigar / vendor / person', type: 'party', kinds: ['karigar', 'vendor', 'salesman', 'tenant', 'other'],
        labels: { issue: 'Karigar', receive: 'Karigar', buy_metal: 'Bought from', client_deal: 'Bought from (vendor)', sale: 'Person (optional)', sell_metal: 'Sold / sent to', money_in: 'Received from', money_out: 'Paid to', expense: 'Paid to' } },
      { name: 'client', label: 'Client name', type: 'text', showFor: ['client_deal', 'sale'], hint: 'who it is for' },
      { name: 'metal', label: 'Metal', type: 'select', default: 'gold', options: [{ value: 'gold', label: 'Gold' }, { value: 'silver', label: 'Silver' }], showFor: METAL_ACTS },
      { name: 'item', label: 'Item / details', type: 'text', labels: { expense: 'Expense for', money_in: 'Details', money_out: 'Details', other: 'Details' } },
      { name: 'quantity', label: 'Pieces', type: 'int', showFor: METAL_ACTS },
      { name: 'weight', label: 'Weight (g)', type: 'number', step: '0.001', showFor: METAL_ACTS },
      { name: 'purity', label: 'Purity %', type: 'number', step: '0.01', hint: '99.5 fine, 91.6 = 22K, 75 = 18K', showFor: METAL_ACTS },
      { name: 'rate_unit', label: 'Rate is', type: 'select', default: '10g', options: RATE_UNITS.map(({ value, label }) => ({ value, label })), showFor: ['buy_metal', 'client_deal', 'sale', 'sell_metal', 'issue', 'receive'] },
      { name: 'rate', label: 'Rate ₹', type: 'number', step: '0.01', showFor: ['buy_metal', 'client_deal', 'sale', 'sell_metal', 'issue', 'receive'],
        labels: { client_deal: 'Purchase rate ₹', buy_metal: 'Purchase rate ₹', sale: 'Sale rate ₹', sell_metal: 'Sale rate ₹', issue: 'Labour / making rate ₹', receive: 'Labour / making rate ₹' } },
      { name: 'amount', label: 'Amount ₹', type: 'number', step: '0.01', hint: 'left empty = weight × rate',
        labels: { client_deal: 'Purchase amount ₹', buy_metal: 'Purchase amount ₹', sale: 'Sale amount ₹', sell_metal: 'Sale amount ₹', issue: 'Labour amount ₹', receive: 'Labour amount ₹' } },
      { name: 'sale_rate', label: 'Sold to client at (rate) ₹', type: 'number', step: '0.01', showFor: ['client_deal'] },
      { name: 'sale_amount', label: 'Sale amount to client ₹', type: 'number', step: '0.01', showFor: ['client_deal'], hint: 'left empty = weight × sale rate' },
      { name: 'pay_mode', label: 'Paid by', type: 'select', options: PAY_MODES, showFor: ['buy_metal', 'client_deal', 'sale', 'sell_metal', 'money_in', 'money_out', 'expense', 'other'] },
      { name: 'note', label: 'Note', type: 'textarea' },
    ],
    // Clears fields that don't apply, fills amounts from weight × rate, and
    // sets the metal direction used for balances.
    prepare(data) {
      const errors = [];
      const act = activityByValue[data.activity];
      if (!act) return { errors };
      for (const f of this.fields) if (f.showFor && !f.showFor.includes(act.value)) data[f.name] = null;
      if (act.metal) {
        if (data.weight === null) errors.push('Weight (g) is required for this entry.');
        if (!data.metal) data.metal = 'gold';
      }
      if (['issue', 'receive'].includes(act.value) && !data.party_id) errors.push('Choose the karigar.');
      if (act.value === 'client_deal' && !data.client) errors.push('Client name is required.');
      if ((data.rate !== null || data.sale_rate !== null) && !data.rate_unit) data.rate_unit = '10g';
      const unit = RATE_UNITS.find((u) => u.value === data.rate_unit);
      const calc = (rate) => {
        const qty = unit && rate !== null ? unit.per(data) : null;
        return qty !== null && Number.isFinite(qty) ? Math.round(qty * rate * 100) / 100 : null;
      };
      if (data.amount === null) data.amount = calc(data.rate);
      if (data.sale_amount === null) data.sale_amount = calc(data.sale_rate);
      if (['money_in', 'money_out', 'expense'].includes(act.value) && data.amount === null) errors.push('Amount ₹ is required.');
      data.direction = act.dir || null;
      return { errors };
    },
    columns: [
      'move_date', 'activity', 'party_id', 'client', 'item', 'weight',
      { label: 'Fine (g)', value: (r) => fine(r.weight, r.purity), format: 'weight' },
      { label: 'Rate ₹', text: (r) => rateText(r.rate, r.rate_unit) },
      'amount',
      { label: 'Sold at ₹', text: (r) => rateText(r.sale_rate, r.rate_unit) },
      'sale_amount',
      { label: 'Margin ₹', value: margin, format: 'money' },
      'pay_mode',
    ],
    filters: [{ name: 'activity' }, { name: 'party_id' }, { name: 'metal' }],
    // Permanent delete, on the owner's request (shown on every entry).
    deletable: () => true,
    searchable: ['item', 'client', 'note'],
    totals: (rows) => [
      { label: 'Metal bought', value: sumBy(rows, ['buy_metal'], 'weight'), format: 'weight' },
      { label: 'Spent on metal', value: sumBy(rows, ['buy_metal'], 'amount'), format: 'money' },
      { label: 'Net given to karigars', value: sumBy(rows, ['issue'], 'weight') - sumBy(rows, ['receive'], 'weight'), format: 'signedWeight' },
      { label: 'Client deals margin', value: rows.reduce((a, r) => a + (margin(r) || 0), 0), format: 'money' },
      { label: 'Money in (sales + payments)', value: sumBy(rows, ['sale', 'sell_metal', 'money_in'], 'amount') + sumBy(rows, ['client_deal'], 'sale_amount'), format: 'money' },
      { label: 'Money out (purchases + payments + expenses)', value: sumBy(rows, ['buy_metal', 'client_deal', 'money_out', 'expense'], 'amount'), format: 'money' },
    ],
  },
  {
    key: 'approvals',
    title: 'Approval (Salesmen)',
    singular: 'approval',
    table: 'erp_approvals',
    intro: 'Pieces given to salesmen on approval. Mark them returned when they come back — outstanding weight is calculated per salesman.',
    orderBy: "CASE WHEN status = 'out' THEN 0 ELSE 1 END, issue_date DESC, id DESC",
    fields: [
      { name: 'salesman_id', label: 'Salesman', type: 'party', kinds: ['salesman'], required: true },
      { name: 'issue_date', label: 'Date given', type: 'date', required: true },
      { name: 'item', label: 'Item', type: 'text', required: true },
      { name: 'quantity', label: 'Pieces', type: 'int' },
      { name: 'weight', label: 'Weight (g)', type: 'number', step: '0.001', required: true },
      { name: 'rate', label: 'Rate', type: 'number', step: '0.01' },
      { name: 'status', label: 'Status', type: 'select', required: true, options: [{ value: 'out', label: 'Out with salesman' }, { value: 'returned', label: 'Returned' }] },
      { name: 'return_date', label: 'Return date', type: 'date' },
      { name: 'returned_weight', label: 'Returned weight (g)', type: 'number', step: '0.001', hint: 'Leave empty if the full weight came back' },
      { name: 'note', label: 'Note', type: 'textarea' },
    ],
    columns: ['salesman_id', 'issue_date', 'item', 'quantity', 'weight', 'status', 'return_date', 'returned_weight'],
    filters: [{ name: 'status' }, { name: 'salesman_id' }],
    totals: (rows) => [
      { label: 'Out now (pieces)', value: rows.filter((r) => r.status === 'out').reduce((a, r) => a + (r.quantity || 0), 0), format: 'int' },
      { label: 'Out now (weight)', value: rows.filter((r) => r.status === 'out').reduce((a, r) => a + (num(r.weight) || 0), 0), format: 'weight' },
    ],
  },
  {
    key: 'client_orders',
    title: 'Client Orders',
    singular: 'client order',
    table: 'erp_orders',
    fixed: { order_kind: 'customer' },
    intro: 'Orders you receive from clients, with status.',
    orderBy: "CASE WHEN status = 'pending' THEN 0 ELSE 1 END, order_date DESC NULLS LAST, id DESC",
    fields: [
      { name: 'order_date', label: 'Date', type: 'date' },
      { name: 'customer', label: 'Client', type: 'text', required: true },
      { name: 'item', label: 'Item / order', type: 'text', required: true },
      { name: 'weight', label: 'Weight (g)', type: 'text', hint: 'A range like 1.5-2 is fine' },
      { name: 'quantity', label: 'Quantity', type: 'int' },
      { name: 'vendor_id', label: 'Given to vendor', type: 'party', kinds: ['vendor', 'karigar'] },
      { name: 'status', label: 'Status', type: 'select', required: true, options: [{ value: 'pending', label: 'Pending' }, { value: 'received', label: 'Delivered' }] },
      { name: 'received_date', label: 'Delivered date', type: 'date' },
      { name: 'note', label: 'Note', type: 'textarea' },
    ],
    columns: ['order_date', 'customer', 'item', 'weight', 'quantity', { label: 'Total wt (g)', value: (r) => orderTotal(r), format: 'weight' }, 'vendor_id', 'status', 'received_date'],
    filters: [{ name: 'status' }],
    // Permanent delete, offered once the order is delivered.
    deletable: (r) => r.status === 'received',
    totals: (rows) => [{ label: 'Pending', value: rows.filter((r) => r.status === 'pending').length, format: 'int' }],
  },
  {
    key: 'factory_orders',
    title: 'Factory Orders',
    singular: 'factory order',
    table: 'erp_orders',
    fixed: { order_kind: 'vendor' },
    intro: 'What you have ordered from your factory, grouped by item type — each chain, ring, tops, jhumki, set or pendal with its weight.',
    orderBy: "item ASC, id ASC",
    groupBy: 'category',
    fields: [
      { name: 'category', label: 'Item type', type: 'select', required: true, options: ORDER_CATEGORIES },
      { name: 'item', label: 'Item name / design', type: 'text', required: true, hint: 'e.g. Rope chain 20"' },
      { name: 'weight', label: 'Weight (g)', type: 'text', hint: 'per piece; a range like 1.5-2 is fine' },
      { name: 'quantity', label: 'Quantity', type: 'int' },
      { name: 'vendor_id', label: 'Factory / vendor', type: 'party', kinds: ['vendor', 'karigar'] },
      { name: 'order_date', label: 'Order date', type: 'date' },
      { name: 'status', label: 'Status', type: 'select', required: true, options: [{ value: 'pending', label: 'Pending' }, { value: 'received', label: 'Received' }] },
      { name: 'received_date', label: 'Received date', type: 'date' },
      { name: 'note', label: 'Note', type: 'textarea' },
    ],
    columns: ['item', 'weight', 'quantity', { label: 'Total wt (g)', value: (r) => orderTotal(r), format: 'weight' }, 'vendor_id', 'order_date', 'status', 'received_date'],
    filters: [{ name: 'category' }, { name: 'weight', distinct: true, numeric: true }, { name: 'status' }, { name: 'vendor_id' }],
    // Permanent delete, offered once the order is received.
    deletable: (r) => r.status === 'received',
    groupTotals: (rows) => ({ quantity: rows.reduce((a, r) => a + (r.quantity || 0), 0), weight: rows.reduce((a, r) => a + (orderTotal(r) || 0), 0) }),
    totals: (rows) => [
      { label: 'Pending', value: rows.filter((r) => r.status === 'pending').length, format: 'int' },
      { label: 'Pending weight', value: rows.filter((r) => r.status === 'pending').reduce((a, r) => a + (orderTotal(r) || 0), 0), format: 'weight' },
    ],
  },
  {
    key: 'repairs',
    title: 'Repairs (Karigar)',
    singular: 'repair',
    table: 'erp_repairs',
    intro: 'Gold given to karigars for repair, and whether the entry is also made in the main software.',
    orderBy: "CASE WHEN status = 'out' THEN 0 ELSE 1 END, given_date DESC, id DESC",
    fields: [
      { name: 'karigar_id', label: 'Karigar', type: 'party', kinds: ['karigar'], required: true },
      { name: 'given_date', label: 'Date given', type: 'date', required: true },
      { name: 'weight', label: 'Weight (g)', type: 'number', step: '0.001', required: true },
      { name: 'purity', label: 'Purity %', type: 'number', step: '0.01' },
      { name: 'purpose', label: 'Purpose', type: 'text' },
      { name: 'status', label: 'Status', type: 'select', required: true, options: [{ value: 'out', label: 'With karigar' }, { value: 'returned', label: 'Returned' }] },
      { name: 'in_main', label: 'Entered in main software?', type: 'select', required: true, options: [{ value: 'no', label: 'No — not yet' }, { value: 'yes', label: 'Yes — entered' }] },
      { name: 'note', label: 'Note', type: 'textarea' },
    ],
    columns: ['karigar_id', 'given_date', 'weight', 'purity', 'purpose', 'status', 'in_main'],
    filters: [{ name: 'status' }, { name: 'in_main' }, { name: 'karigar_id' }],
    totals: (rows) => [
      { label: 'With karigars now', value: rows.filter((r) => r.status === 'out').reduce((a, r) => a + (num(r.weight) || 0), 0), format: 'weight' },
      { label: 'Not yet in main software', value: rows.filter((r) => r.in_main !== 'yes').length, format: 'int' },
    ],
  },
  {
    key: 'rates',
    title: 'Vendor Rate List',
    singular: 'rate',
    table: 'erp_vendor_rates',
    intro: 'Each vendor’s rate per item.',
    orderBy: 'item ASC, rate ASC NULLS LAST, id ASC',
    fields: [
      { name: 'vendor_id', label: 'Vendor', type: 'party', kinds: ['vendor'], required: true },
      { name: 'item', label: 'Item', type: 'text', required: true },
      { name: 'rate', label: 'Rate', type: 'number', step: '0.01' },
    ],
    columns: ['vendor_id', 'item', 'rate'],
    filters: [{ name: 'item', distinct: true }, { name: 'vendor_id' }],
    searchable: ['item'],
  },
  {
    key: 'rent',
    title: 'Rent Received',
    singular: 'rent entry',
    table: 'erp_rent',
    intro: 'Rent received from tenants.',
    orderBy: 'received_date DESC, id DESC',
    fields: [
      { name: 'tenant_id', label: 'Tenant', type: 'party', kinds: ['tenant'], required: true },
      { name: 'received_date', label: 'Date received', type: 'date', required: true },
      { name: 'period_upto', label: 'Rent paid up to', type: 'date' },
      { name: 'amount', label: 'Amount ₹', type: 'number', step: '0.01', required: true },
    ],
    columns: ['tenant_id', 'received_date', 'period_upto', 'amount'],
    filters: [{ name: 'tenant_id' }],
    totals: (rows) => [{ label: 'Total received', value: rows.reduce((a, r) => a + (num(r.amount) || 0), 0), format: 'money' }],
  },
  {
    key: 'staff_sales',
    title: 'Staff Sales',
    singular: 'sale',
    table: 'erp_staff_sales',
    intro: 'Which staff member sold which item, and its gold weight. Filter by staff and dates to see each person’s total. Add staff under Contacts with type “Staff”.',
    orderBy: 'sale_date DESC, id DESC',
    dateField: 'sale_date',
    fields: [
      { name: 'sale_date', label: 'Date', type: 'date', required: true },
      { name: 'staff_id', label: 'Staff', type: 'party', kinds: ['staff'], required: true },
      { name: 'item', label: 'Item name', type: 'text', required: true },
      { name: 'weight', label: 'Gold weight (g)', type: 'number', step: '0.001', required: true },
    ],
    columns: ['sale_date', 'staff_id', 'item', 'weight'],
    filters: [{ name: 'staff_id' }],
    searchable: ['item'],
    totals: (rows) => [
      { label: 'Items sold', value: rows.length, format: 'int' },
      { label: 'Total gold weight', value: rows.reduce((a, r) => a + (num(r.weight) || 0), 0), format: 'weight' },
    ],
  },
  {
    key: 'boxes',
    title: 'Box Weights',
    singular: 'box check',
    table: 'erp_box_checks',
    intro: 'Weekly weight of each stock box. Each box shows its change since the previous check (red = less); Total is Box 1–4.',
    orderBy: 'check_date DESC, id DESC',
    fields: [
      { name: 'check_date', label: 'Date', type: 'date', required: true },
      { name: 'box1', label: 'Box 1 (g)', type: 'number', step: '0.001' },
      { name: 'box2', label: 'Box 2 (g)', type: 'number', step: '0.001' },
      { name: 'box3', label: 'Box 3 (g)', type: 'number', step: '0.001' },
      { name: 'box4', label: 'Box 4 (g)', type: 'number', step: '0.001' },
      { name: 'box5', label: 'Box 5 (P) (g)', type: 'number', step: '0.001' },
      { name: 'note', label: 'Note', type: 'textarea' },
    ],
    columns: [
      'check_date',
      ...['box1', 'box2', 'box3', 'box4'].flatMap((k, n) => [k, boxDiff(`Δ ${n + 1}`, (r) => num(r[k]))]),
      { label: 'Total (1–4)', value: (r) => boxTotal(r), format: 'weight' },
      boxDiff('Δ Total', boxTotal),
      'box5', boxDiff('Δ 5', (r) => num(r.box5)),
    ],
  },
  {
    key: 'parties',
    title: 'Contacts',
    singular: 'contact',
    table: 'erp_parties',
    intro: 'Vendors, karigars, salesmen and tenants are offered in the other screens. Leads (customers / retailers) stay only in this list and are not linked anywhere else.',
    orderBy: 'kind ASC, name ASC',
    fields: [
      { name: 'kind', label: 'Type', type: 'select', required: true, options: PARTY_KINDS },
      { name: 'name', label: 'Name', type: 'text', required: true },
      { name: 'firm', label: 'Firm / shop', type: 'text' },
      { name: 'phone', label: 'Phone', type: 'text' },
      { name: 'whatsapp', label: 'WhatsApp', type: 'text' },
      { name: 'category', label: 'Category', type: 'text' },
      { name: 'area', label: 'Area', type: 'text' },
      { name: 'state', label: 'State', type: 'text' },
      { name: 'remark', label: 'Remark', type: 'textarea' },
    ],
    columns: ['kind', 'name', 'firm', 'phone', 'category', 'area', 'state'],
    filters: [{ name: 'kind' }],
    columnFilters: true,
    searchable: ['name', 'firm', 'phone', 'category', 'area', 'state', 'remark'],
  },
];

// Change since the previous (older, not cancelled) check; rows are newest first.
function boxDiff(label, get) {
  return {
    label,
    diff: true,
    value: (r, i, rows) => {
      const prev = rows.slice(i + 1).find((x) => !x.cancelled_at);
      return prev && get(r) !== null && get(prev) !== null ? get(r) - get(prev) : null;
    },
    format: 'signedWeight',
  };
}

function boxTotal(r) {
  return ['box1', 'box2', 'box3', 'box4'].reduce((a, k) => a + (num(r[k]) || 0), 0);
}

const byKey = Object.fromEntries(MODULES.map((m) => [m.key, m]));

module.exports = { MODULES, byKey, PARTY_KINDS, ACTIVITIES, num };
