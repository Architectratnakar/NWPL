import crypto from 'crypto';
import { env } from '../../config/env';
import { AppError as HttpError } from '../../lib/http';
import type { GatewayPayment, PaymentGateway } from './gateway';

/** Constant-time compare of two hex signatures */
export function safeEqualHex(a: string, b: string) {
  if (!/^[0-9a-f]+$/i.test(a) || !/^[0-9a-f]+$/i.test(b) || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}
export const hmacHex = (secret: string, data: string | Buffer) => crypto.createHmac('sha256', secret).update(data).digest('hex');

type Json = Record<string, unknown>;

async function call(method: 'GET' | 'POST', path: string, body?: Json): Promise<Json> {
  const auth = Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64');
  let res: Response;
  try {
    res = await fetch(`${env.RAZORPAY_API_BASE}${path}`, {
      method,
      headers: { authorization: `Basic ${auth}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new HttpError(502, 'GATEWAY_DOWN', 'The payment gateway could not be reached. Please try again in a minute.');
  }
  const data = (await res.json().catch(() => ({}))) as Json;
  if (!res.ok) {
    const msg = ((data.error as Json | undefined)?.description as string) || `Payment gateway error ${res.status}`;
    throw new HttpError(res.status >= 500 ? 502 : 400, 'GATEWAY_ERROR', msg);
  }
  return data;
}

const payment = (p: Json): GatewayPayment => ({
  id: String(p.id),
  orderId: (p.order_id as string) ?? null,
  amount: Number(p.amount),
  currency: String(p.currency ?? 'INR'),
  status: String(p.status),
  method: (p.method as string) ?? null,
  errorDescription: (p.error_description as string) ?? null,
});

export const razorpay: PaymentGateway = {
  name: 'RAZORPAY',
  get keyId() { return env.RAZORPAY_KEY_ID; },
  async createOrder(amountPaise, receipt, notes) {
    const o = await call('POST', '/orders', { amount: amountPaise, currency: 'INR', receipt: receipt.slice(0, 40), notes, payment_capture: 1 });
    return { id: String(o.id), amount: Number(o.amount), currency: String(o.currency), status: String(o.status) };
  },
  async fetchPayment(id) { return payment(await call('GET', `/payments/${encodeURIComponent(id)}`)); },
  async capture(id, amountPaise) { return payment(await call('POST', `/payments/${encodeURIComponent(id)}/capture`, { amount: amountPaise, currency: 'INR' })); },
  async orderPayments(orderId) {
    const r = await call('GET', `/orders/${encodeURIComponent(orderId)}/payments`);
    return ((r.items as Json[]) ?? []).map(payment);
  },
  async refund(id, amountPaise, notes) {
    const r = await call('POST', `/payments/${encodeURIComponent(id)}/refund`, { amount: amountPaise, notes, speed: 'normal' });
    return { id: String(r.id), amount: Number(r.amount), status: String(r.status) };
  },
  verifyCheckout(orderId, paymentId, signature) {
    if (!env.RAZORPAY_KEY_SECRET) return false;
    return safeEqualHex(hmacHex(env.RAZORPAY_KEY_SECRET, `${orderId}|${paymentId}`), signature);
  },
  verifyWebhook(rawBody, signature) {
    if (!env.RAZORPAY_WEBHOOK_SECRET) return false;
    return safeEqualHex(hmacHex(env.RAZORPAY_WEBHOOK_SECRET, rawBody), signature);
  },
};
