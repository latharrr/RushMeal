// Opens Razorpay Standard Checkout for the order in the signed link, then asks the server to verify the result.
const token = location.pathname.split('/').pop();
const $ = (id) => document.getElementById(id);
const rupees = (n) => '₹' + n;

function show(d) {
  $('shop').textContent = d.shop ? `${d.shop} · ${d.number}` : '';
  $('amount').textContent = d.total ? rupees(d.total) : '';
  if (d.whatsapp) {
    $('wa').href = `https://wa.me/${d.whatsapp}`;
    $('wa').hidden = false;
  }
}
function done(title, msg) {
  $('title').textContent = title;
  $('msg').textContent = msg;
  $('pay').hidden = true;
}
function loadCheckout() {
  return new Promise((resolve, reject) => {
    if (window.Razorpay) return resolve();
    const s = document.createElement('script');
    s.src = 'https://checkout.razorpay.com/v1/checkout.js';
    s.onload = resolve;
    s.onerror = () => reject(new Error('Could not load the payment window. Check your connection and try again.'));
    document.head.appendChild(s);
  });
}

async function verify(resp) {
  $('msg').textContent = 'Confirming your payment…';
  const r = await fetch(`/pay/api/${token}/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(resp) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || 'Could not confirm the payment. If money was taken, it will show in WhatsApp shortly.');
  done('Paid ✓', 'Your order is confirmed. Go back to WhatsApp for updates and your pickup code.');
}

async function open(d) {
  await loadCheckout();
  const rz = new window.Razorpay({
    key: d.keyId,
    order_id: d.orderId,
    amount: d.amountPaise,
    currency: 'INR',
    name: 'RushMeal',
    description: d.description,
    prefill: { name: d.name, contact: d.contact },
    theme: { color: '#d9480f' },
    handler: (resp) => verify(resp).catch((e) => done('Almost there', e.message)),
    modal: { ondismiss: () => { $('msg').textContent = 'Payment not completed.'; $('pay').hidden = false; } },
  });
  rz.on('payment.failed', () => { $('msg').textContent = 'That payment failed. You can try again.'; });
  rz.open();
}

(async () => {
  try {
    const r = await fetch(`/pay/api/${token}`);
    const d = await r.json();
    if (!r.ok) return done('Link expired', d.error || 'This link does not work.');
    show(d);
    if (d.status === 'paid') return done('Already paid ✓', 'This order is paid. Check WhatsApp for your pickup code.');
    if (d.status !== 'pay') return done(d.status === 'cancelled' ? 'Order cancelled' : 'Payment closed', 'This order can no longer be paid. Send "order" to RushMeal on WhatsApp to start again.');
    $('title').textContent = 'Pay for your order';
    $('pay').hidden = false;
    $('pay').textContent = `Pay ${rupees(d.total)}`;
    $('pay').onclick = () => open(d).catch((e) => ($('msg').textContent = e.message));
    open(d).catch((e) => ($('msg').textContent = e.message));
  } catch {
    done('Something went wrong', 'Please reload, or go back to WhatsApp.');
  }
})();
