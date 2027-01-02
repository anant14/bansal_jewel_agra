// Staff sales, many items at once: add / remove lines and keep a running total.
(function () {
  var form = document.querySelector('form.erp-bulk');
  if (!form) return;
  var tbody = form.querySelector('.erp-bulk__table tbody');
  var count = form.querySelector('.erp-bulk__count');
  var total = form.querySelector('.erp-bulk__total');

  function renumber() {
    var n = 0;
    var sum = 0;
    tbody.querySelectorAll('tr').forEach(function (tr, i) {
      tr.querySelector('.erp-bulk__n').textContent = i + 1;
      var item = tr.querySelector('input[name=item]').value.trim();
      var w = parseFloat(tr.querySelector('input[name=weight]').value);
      if (item || !isNaN(w)) n++;
      if (!isNaN(w)) sum += w;
    });
    count.textContent = n;
    total.textContent = sum.toFixed(3);
  }

  function addLines(k) {
    var first = null;
    for (var i = 0; i < k; i++) {
      var tr = tbody.querySelector('tr').cloneNode(true);
      tr.querySelectorAll('input').forEach(function (inp) { inp.value = ''; });
      tbody.appendChild(tr);
      if (!first) first = tr;
    }
    renumber();
    return first;
  }

  form.querySelector('.erp-bulk__more').addEventListener('click', function () {
    var tr = addLines(5);
    tr.querySelector('input[name=item]').focus();
  });

  tbody.addEventListener('click', function (e) {
    if (!e.target.classList.contains('erp-bulk__remove')) return;
    var tr = e.target.closest('tr');
    if (tbody.querySelectorAll('tr').length > 1) tr.remove();
    else tr.querySelectorAll('input').forEach(function (inp) { inp.value = ''; });
    renumber();
  });

  tbody.addEventListener('input', renumber);

  // Enter in a weight box moves to the next line's item (adding lines as needed)
  // instead of submitting the form early.
  tbody.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' || e.target.tagName !== 'INPUT') return;
    e.preventDefault();
    var tr = e.target.closest('tr');
    if (e.target.name === 'item') { tr.querySelector('input[name=weight]').focus(); return; }
    var next = tr.nextElementSibling || addLines(5);
    next.querySelector('input[name=item]').focus();
  });

  renumber();
})();
