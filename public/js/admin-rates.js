// Update Today's Rates: typing the 24K rate fills 22K and 18K by purity
// (same ratios as the live rates). A 22K/18K value typed by hand is kept.
(function () {
  var r24 = document.querySelector('input[name=rate_GOLD_24K]');
  if (!r24) return;
  var derived = [
    { input: document.querySelector('input[name=rate_GOLD_22K]'), fineness: 916 },
    { input: document.querySelector('input[name=rate_GOLD_18K]'), fineness: 750 },
  ].filter(function (d) { return d.input; });

  derived.forEach(function (d) {
    d.input.dataset.auto = '1';
    d.input.addEventListener('input', function () { d.input.dataset.auto = d.input.value === '' ? '1' : ''; });
  });

  r24.addEventListener('input', function () {
    var v = parseFloat(r24.value);
    derived.forEach(function (d) {
      if (d.input.dataset.auto !== '1') return;
      d.input.value = isFinite(v) && v > 0 ? Math.round((v * d.fineness) / 999) : '';
    });
  });
})();
