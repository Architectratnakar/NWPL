/**
 * Small interface for an online payment gateway. Razorpay is the first one; Cashfree / PayU can be added
 * later by writing another file with the same functions and returning it from getGateway().
 */
export interface GatewayOrder { id: string; amount: number; currency: string; status: string }
export interface GatewayPayment {
  id: string;
  orderId: string | null;
  /** in paise */
  amount: number;
  currency: string;
  /** created | authorized | captured | refunded | failed */
  status: string;
  method: string | null;
  errorDescription: string | null;
}
export interface GatewayRefund { id: string; amount: number; status: string }

export interface PaymentGateway {
  name: 'RAZORPAY';
  /** public key for the browser checkout (never the secret) */
  keyId: string;
  createOrder(amountPaise: number, receipt: string, notes: Record<string, string>): Promise<GatewayOrder>;
  fetchPayment(paymentId: string): Promise<GatewayPayment>;
  capture(paymentId: string, amountPaise: number): Promise<GatewayPayment>;
  orderPayments(orderId: string): Promise<GatewayPayment[]>;
  refund(paymentId: string, amountPaise: number, notes: Record<string, string>): Promise<GatewayRefund>;
  /** checkout handler signature: HMAC-SHA256(order_id|payment_id, key secret) */
  verifyCheckout(orderId: string, paymentId: string, signature: string): boolean;
  /** webhook signature: HMAC-SHA256(raw body, webhook secret) */
  verifyWebhook(rawBody: Buffer, signature: string): boolean;
}
