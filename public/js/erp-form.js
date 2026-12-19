// ERP forms: show only the fields that apply to the chosen activity, change
// labels to match it, and fill amounts from weight × rate as you type (an
// amount you type yourself is never overwritten).
(function () {
  var form = document.querySelector('.erp-dyn-form');
  if (!form) return;
  var activity = form.querySelector('[name=activity]');
  var el = function (name) { return form.querySelector('[name=' + name + ']'); };
  var rows = form.querySelectorAll('[data-field]');

  function applyActivity() {
    var act = activity ? activity.value : '';
    rows.forEach(function (row) {
      var showFor = row.getAttribute('data-show-for');
      row.hidden = Boolean(showFor && act && showFor.split(' ').indexOf(act) === -1);
      var labels = row.getAttribute('data-labels');
      var label = row.querySelector('.erp-label');
      if (label) {
        var map = labels ? JSON.parse(labels) : {};
        label.textContent = map[act] || label.getAttribute('data-default');
      }
    });
  }

  var PER = { '10g': function (w) { return w / 10; }, g: function (w) { return w; }, kg: function (w) { return w / 1000; } };
  function computed(rateName) {
    var rate = parseFloat((el(rateName) || {}).value);
    var unit = (el('rate_unit') || {}).value || '10g';
    if (!isFinite(rate)) return null;
    var qty = unit === 'pc' ? parseFloat((el('quantity') || {}).value) : PER[unit] ? PER[unit](parseFloat((el('weight') || {}).value)) : NaN;
    return isFinite(qty) ? Math.round(qty * rate * 100) / 100 : null;
  }

  var pairs = [['rate', 'amount'], ['sale_rate', 'sale_amount']];
  pairs.forEach(function (p) {
    var target = el(p[1]);
    if (!target || !el(p[0])) return;
    // An existing amount counts as typed-in unless it matches the calculation.
    target.dataset.auto = target.value === '' || Number(target.value) === computed(p[0]) ? '1' : '';
    target.addEventListener('input', function () { target.dataset.auto = target.value === '' ? '1' : ''; });
  });

  function recalc() {
    pairs.forEach(function (p) {
      var target = el(p[1]);
      if (!target || target.dataset.auto !== '1') return;
      var v = computed(p[0]);
      target.value = v === null ? '' : v.toFixed(2);
    });
    var margin = form.querySelector('.erp-margin');
    var buy = parseFloat((el('amount') || {}).value);
    var sell = parseFloat((el('sale_amount') || {}).value);
    if (margin) margin.textContent = isFinite(buy) && isFinite(sell) ? 'Margin: ₹' + (sell - buy).toLocaleString('en-IN', { maximumFractionDigits: 2 }) : '';
  }

  // Margin line under the client sale amount.
  var saleRow = form.querySelector('[data-field=sale_amount]');
  if (saleRow) {
    var m = document.createElement('div');
    m.className = 'erp-margin';
    saleRow.appendChild(m);
  }

  if (activity) activity.addEventListener('change', applyActivity);
  ['weight', 'quantity', 'rate', 'rate_unit', 'sale_rate', 'amount', 'sale_amount'].forEach(function (n) {
    var i = el(n);
    if (i) { i.addEventListener('input', recalc); i.addEventListener('change', recalc); }
  });
  applyActivity();
  recalc();
})();
