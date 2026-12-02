// Razorpay Payment Links over REST. Test mode: standard link (UPI-only links are live-mode only).
export interface PaymentLink {
  id: string;
  url: string;
  status: string; // created | paid | expired | cancelled | partially_paid
  amountPaidPaise?: number;
  paymentId?: string | null;
}
export interface Payments {
  createLink(input: {
    amountPaise: number;
    referenceId: string;
    description: string;
    name: string;
    phone: string;
    expireBy: number; // unix seconds
    orderId: number;
  }): Promise<PaymentLink>;
  fetchLink(id: string): Promise<PaymentLink>;
  cancelLink(id: string): Promise<PaymentLink>;
  refund(paymentId: string, amountPaise: number, notes: Record<string, string>): Promise<{ id: string; status: string }>;
  listRefunds(paymentId: string): Promise<{ id: string; status: string; amountPaise: number }[]>;
}

export function createRazorpay(cfg: { keyId: string; keySecret: string; live: boolean }): Payments {
  const auth = `Basic ${Buffer.from(`${cfg.keyId}:${cfg.keySecret}`).toString('base64')}`;
  const raw = async (path: string, init?: RequestInit) => {
    const res = await fetch(`https://api.razorpay.com/v1${path}`, {
      ...init,
      headers: { authorization: auth, 'content-type': 'application/json' },
    });
    const body = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) throw new Error(`Razorpay ${res.status}: ${body?.error?.description ?? 'request failed'}`);
    return body;
  };
  const call = async (path: string, init?: RequestInit) => {
    const body = await raw(path, init);
    return {
      id: body.id as string,
      url: body.short_url as string,
      status: body.status as string,
      amountPaidPaise: body.amount_paid as number | undefined,
      paymentId: (body.payments?.find((p: any) => p.status === 'captured') ?? body.payments?.[0])?.payment_id ?? null,
    };
  };
  return {
    createLink: (i) =>
      call('/payment_links', {
        method: 'POST',
        body: JSON.stringify({
          amount: i.amountPaise,
          currency: 'INR',
          accept_partial: false,
          ...(cfg.live ? { upi_link: true } : {}),
          expire_by: i.expireBy,
          reference_id: i.referenceId,
          description: i.description.slice(0, 2048),
          customer: { name: i.name, contact: `+${i.phone}` },
          notify: { sms: false, email: false },
          reminder_enable: false,
          notes: { order_id: String(i.orderId) },
        }),
      }),
    fetchLink: (id) => call(`/payment_links/${encodeURIComponent(id)}`),
    cancelLink: (id) => call(`/payment_links/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}' }),
    refund: async (paymentId, amountPaise, notes) => {
      const body = await raw(`/payments/${encodeURIComponent(paymentId)}/refund`, {
        method: 'POST',
        body: JSON.stringify({ amount: amountPaise, speed: 'normal', notes }),
      });
      return { id: String(body.id), status: String(body.status) };
    },
    listRefunds: async (paymentId) => {
      const body = await raw(`/payments/${encodeURIComponent(paymentId)}/refunds`);
      return ((body.items ?? []) as any[]).map((r) => ({ id: String(r.id), status: String(r.status), amountPaise: Number(r.amount) }));
    },
  };
}
