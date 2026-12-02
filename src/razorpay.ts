// Razorpay over REST. A "link" here is a Razorpay Order that the student pays on our own /pay page with Standard
// Checkout (UPI apps open directly on a phone). The names createLink/fetchLink/cancelLink are kept so orders, the
// webhook and the sweeper did not have to change; the id is the Razorpay order id (order_...).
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
    createLink: async (i) => {
      const body = await raw('/orders', {
        method: 'POST',
        body: JSON.stringify({
          amount: i.amountPaise,
          currency: 'INR',
          receipt: i.referenceId.slice(0, 40),
          payment_capture: 1,
          notes: { order_id: String(i.orderId), description: i.description.slice(0, 200) },
        }),
      });
      return { id: body.id as string, url: '', status: 'created', amountPaidPaise: 0, paymentId: null };
    },
    // Orders have no expiry of their own: RushMeal's timer decides, and the sweeper only asks after that.
    fetchLink: async (id) => {
      // Orders made before this change were Payment Links (plink_...): keep asking Razorpay about those the old way.
      if (id.startsWith('plink_')) {
        const b = await raw(`/payment_links/${encodeURIComponent(id)}`);
        return { id: b.id as string, url: b.short_url as string, status: b.status as string, amountPaidPaise: b.amount_paid as number | undefined, paymentId: (b.payments?.find((p: any) => p.status === 'captured') ?? b.payments?.[0])?.payment_id ?? null };
      }
      const o = await raw(`/orders/${encodeURIComponent(id)}`);
      if (o.status !== 'paid') return { id, url: '', status: 'expired', amountPaidPaise: o.amount_paid as number, paymentId: null };
      const pays = await raw(`/orders/${encodeURIComponent(id)}/payments`);
      const items = (pays.items ?? []) as any[];
      return { id, url: '', status: 'paid', amountPaidPaise: o.amount_paid as number, paymentId: (items.find((p) => p.status === 'captured') ?? items[0])?.id ?? null };
    },
    // An unpaid order can't be cancelled at Razorpay. The /pay page refuses it, and a late payment is refunded.
    cancelLink: async (id) => ({ id, url: '', status: 'cancelled' }),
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
