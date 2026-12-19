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
  { value: 'customer', label: 'Customer / Retailer' },
  { value: 'tenant', label: 'Tenant' },
  { value: 'other', label: 'Other' },
];

const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const fine = (weight, purity) => (num(weight) !== null && num(purity) !== null ? (num(weight) * num(purity)) / 100 : null);

const MODULES = [
  {
    key: 'ledger',
    title: 'Metal Ledger',
    singular: 'movement',
    table: 'erp_metal_moves',
    intro: 'Every gold or silver movement — given out or received — with the person, weight and purity. Balances below are worked out automatically.',
    orderBy: 'move_date DESC, id DESC',
    fields: [
      { name: 'move_date', label: 'Date', type: 'date', required: true },
      { name: 'direction', label: 'In / Out', type: 'select', required: true, options: [{ value: 'out', label: 'OUT — given' }, { value: 'in', label: 'IN — received' }] },
      { name: 'party_id', label: 'Person', type: 'party', kinds: ['karigar', 'vendor', 'customer', 'salesman', 'other'] },
      { name: 'metal', label: 'Metal', type: 'select', required: true, options: [{ value: 'gold', label: 'Gold' }, { value: 'silver', label: 'Silver' }] },
      { name: 'item', label: 'Item', type: 'text' },
      { name: 'quantity', label: 'Pieces', type: 'int' },
      { name: 'weight', label: 'Weight (g)', type: 'number', step: '0.001', required: true },
      { name: 'purity', label: 'Purity %', type: 'number', step: '0.01', hint: 'e.g. 91.6 for 22K, 75 for 18K' },
      { name: 'rate', label: 'Rate', type: 'number', step: '0.01' },
      { name: 'amount', label: 'Amount ₹', type: 'number', step: '0.01' },
      { name: 'note', label: 'Note', type: 'textarea' },
    ],
    columns: ['move_date', 'direction', 'party_id', 'metal', 'item', 'quantity', 'weight', 'purity', { label: 'Fine (g)', value: (r) => fine(r.weight, r.purity), format: 'weight' }, 'amount'],
    filters: [{ name: 'direction' }, { name: 'metal' }, { name: 'party_id' }],
    totals: (rows) => {
      const sum = (dir) => rows.filter((r) => r.direction === dir).reduce((a, r) => a + (num(r.weight) || 0), 0);
      return [
        { label: 'Total OUT', value: sum('out'), format: 'weight' },
        { label: 'Total IN', value: sum('in'), format: 'weight' },
        { label: 'Net (OUT − IN)', value: sum('out') - sum('in'), format: 'weight' },
      ];
    },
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
    key: 'orders',
    title: 'Orders',
    singular: 'order',
    table: 'erp_orders',
    intro: 'Orders placed with vendors and customer orders, with status.',
    orderBy: "CASE WHEN status = 'pending' THEN 0 ELSE 1 END, order_date DESC NULLS LAST, id DESC",
    fields: [
      { name: 'order_kind', label: 'Type', type: 'select', required: true, options: [{ value: 'vendor', label: 'To vendor' }, { value: 'customer', label: 'From customer' }] },
      { name: 'order_date', label: 'Date', type: 'date' },
      { name: 'customer', label: 'Customer', type: 'text' },
      { name: 'vendor_id', label: 'Vendor', type: 'party', kinds: ['vendor'] },
      { name: 'item', label: 'Item / order', type: 'text', required: true },
      { name: 'weight', label: 'Weight (g)', type: 'text', hint: 'A range like 1.5-2 is fine' },
      { name: 'quantity', label: 'Quantity', type: 'int' },
      { name: 'status', label: 'Status', type: 'select', required: true, options: [{ value: 'pending', label: 'Pending' }, { value: 'received', label: 'Received / delivered' }] },
      { name: 'received_date', label: 'Received date', type: 'date' },
      { name: 'note', label: 'Note', type: 'textarea' },
    ],
    columns: ['order_kind', 'order_date', 'customer', 'vendor_id', 'item', 'weight', 'quantity', { label: 'Total wt (g)', value: (r) => (Number.isFinite(Number(r.weight)) && r.weight !== null && r.weight !== '' && r.quantity ? Number(r.weight) * r.quantity : null), format: 'weight' }, 'status'],
    filters: [{ name: 'order_kind' }, { name: 'status' }, { name: 'vendor_id' }],
    totals: (rows) => [{ label: 'Pending', value: rows.filter((r) => r.status === 'pending').length, format: 'int' }],
  },
  {
    key: 'repairs',
    title: 'Repairs (Karigar)',
    singular: 'repair',
    table: 'erp_repairs',
    intro: 'Gold given to karigars for repair, and when it came back.',
    orderBy: "CASE WHEN status = 'out' THEN 0 ELSE 1 END, given_date DESC, id DESC",
    fields: [
      { name: 'karigar_id', label: 'Karigar', type: 'party', kinds: ['karigar'], required: true },
      { name: 'given_date', label: 'Date given', type: 'date', required: true },
      { name: 'weight', label: 'Weight (g)', type: 'number', step: '0.001', required: true },
      { name: 'purity', label: 'Purity %', type: 'number', step: '0.01' },
      { name: 'purpose', label: 'Purpose', type: 'text' },
      { name: 'status', label: 'Status', type: 'select', required: true, options: [{ value: 'out', label: 'With karigar' }, { value: 'returned', label: 'Returned' }] },
      { name: 'return_date', label: 'Return date', type: 'date' },
      { name: 'returned_weight', label: 'Returned weight (g)', type: 'number', step: '0.001' },
      { name: 'note', label: 'Note', type: 'textarea' },
    ],
    columns: ['karigar_id', 'given_date', 'weight', 'purity', 'purpose', 'status', 'return_date', 'returned_weight'],
    filters: [{ name: 'status' }, { name: 'karigar_id' }],
    totals: (rows) => [{ label: 'With karigars now', value: rows.filter((r) => r.status === 'out').reduce((a, r) => a + (num(r.weight) || 0), 0), format: 'weight' }],
  },
  {
    key: 'rates',
    title: 'Vendor Rate List',
    singular: 'rate',
    table: 'erp_vendor_rates',
    intro: 'Each vendor’s rate per item.',
    orderBy: 'id ASC',
    fields: [
      { name: 'vendor_id', label: 'Vendor', type: 'party', kinds: ['vendor'], required: true },
      { name: 'item', label: 'Item', type: 'text', required: true },
      { name: 'rate', label: 'Rate', type: 'number', step: '0.01' },
      { name: 'note', label: 'Note', type: 'textarea' },
    ],
    columns: ['vendor_id', 'item', 'rate', 'note'],
    filters: [{ name: 'vendor_id' }],
  },
  {
    key: 'payal',
    title: 'Payal Sales',
    singular: 'sale',
    table: 'erp_payal_sales',
    intro: 'Silver payal sales, with any old silver taken in exchange.',
    orderBy: 'sale_date DESC NULLS LAST, id DESC',
    fields: [
      { name: 'sale_date', label: 'Date', type: 'date' },
      { name: 'customer', label: 'Customer', type: 'text', required: true },
      { name: 'weight', label: 'Weight (g)', type: 'number', step: '0.001' },
      { name: 'quantity', label: 'Pieces', type: 'int' },
      { name: 'rate', label: 'Rate', type: 'number', step: '0.01' },
      { name: 'amount', label: 'Amount ₹', type: 'number', step: '0.01' },
      { name: 'old_silver', label: 'Old silver taken', type: 'text', hint: 'e.g. 100 g' },
      { name: 'note', label: 'Note', type: 'textarea' },
    ],
    columns: ['sale_date', 'customer', 'weight', 'quantity', 'rate', 'amount', 'old_silver'],
    totals: (rows) => [
      { label: 'Total weight', value: rows.reduce((a, r) => a + (num(r.weight) || 0), 0), format: 'weight' },
      { label: 'Total amount', value: rows.reduce((a, r) => a + (num(r.amount) || 0), 0), format: 'money' },
    ],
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
      { name: 'note', label: 'Note', type: 'textarea' },
    ],
    columns: ['tenant_id', 'received_date', 'period_upto', 'amount', 'note'],
    filters: [{ name: 'tenant_id' }],
    totals: (rows) => [{ label: 'Total received', value: rows.reduce((a, r) => a + (num(r.amount) || 0), 0), format: 'money' }],
  },
  {
    key: 'boxes',
    title: 'Box Weights',
    singular: 'box check',
    table: 'erp_box_checks',
    intro: 'Weight of each stock box on a date. Total is Box 1–4; the difference is against the previous check.',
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
    columns: ['check_date', 'box1', 'box2', 'box3', 'box4',
      { label: 'Total (1–4)', value: (r) => boxTotal(r), format: 'weight' },
      { label: 'Diff vs previous', value: (r, i, rows) => { const prev = rows[i + 1]; return prev ? boxTotal(r) - boxTotal(prev) : null; }, format: 'signedWeight' },
      'box5'],
  },
  {
    key: 'items',
    title: 'Stock Items',
    singular: 'stock item',
    table: 'erp_stock_items',
    intro: 'The item list used for stock checks.',
    orderBy: 'name ASC',
    fields: [
      { name: 'name', label: 'Item name', type: 'text', required: true },
      { name: 'purity', label: 'Purity', type: 'text', hint: 'e.g. 22KT' },
      { name: 'note', label: 'Note', type: 'textarea' },
    ],
    columns: ['name', 'purity', 'note'],
  },
  {
    key: 'parties',
    title: 'Contacts',
    singular: 'contact',
    table: 'erp_parties',
    intro: 'Vendors, karigars, salesmen, retailers and tenants — used in every other screen.',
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
    searchable: ['name', 'firm', 'phone', 'category', 'area', 'state', 'remark'],
  },
];

function boxTotal(r) {
  return ['box1', 'box2', 'box3', 'box4'].reduce((a, k) => a + (num(r[k]) || 0), 0);
}

const byKey = Object.fromEntries(MODULES.map((m) => [m.key, m]));

module.exports = { MODULES, byKey, PARTY_KINDS, num };
