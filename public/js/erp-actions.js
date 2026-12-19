// ERP buttons: Print, and "are you sure?" before deleting.
(function () {
  document.querySelectorAll('[data-print]').forEach(function (b) {
    b.addEventListener('click', function () { window.print(); });
  });
  // Filter boxes under each column heading (contacts): rows must match all.
  document.querySelectorAll('table.erp-colfilter').forEach(function (table) {
    var inputs = table.querySelectorAll('input[data-col]');
    var count = table.querySelector('.erp-colfilter__count');
    var rows = table.querySelectorAll('tbody tr');
    function apply() {
      var terms = [];
      inputs.forEach(function (i) { if (i.value.trim()) terms.push([Number(i.getAttribute('data-col')), i.value.trim().toLowerCase()]); });
      var shown = 0;
      rows.forEach(function (tr) {
        var ok = terms.every(function (t) { var td = tr.children[t[0]]; return td && td.textContent.toLowerCase().indexOf(t[1]) !== -1; });
        tr.hidden = !ok;
        if (ok) shown++;
      });
      if (count) count.textContent = terms.length ? shown + ' / ' + rows.length : '';
    }
    inputs.forEach(function (i) { i.addEventListener('input', apply); });
  });
  document.querySelectorAll('form[data-confirm]').forEach(function (f) {
    f.addEventListener('submit', function (e) {
      if (!window.confirm(f.getAttribute('data-confirm'))) e.preventDefault();
    });
  });
})();
