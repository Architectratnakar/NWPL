/**
 * "Shop for another member": a distributor places an order for ANOTHER distributor's ID and pays it from
 * their OWN Billing wallet (never the Income wallet).
 *
 *  - The order belongs to the other member: BV, activation / upgrade and income are theirs; the invoice is billed to them.
 *  - The payer's Billing wallet is debited in the same transaction that pays the order (markOrderPaid).
 *  - The Payment remembers who paid (Payment.raw.payerMemberId) — a return refunds the PAYER's Billing wallet.
 *  - Plan settings → orders.buyForOthers: ANY member, only the DOWNLINE (placement team or own directs), or OFF.
 *  - Double-click safe: the same orderKey twice returns the first order.
 */
import type { Request } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { badRequest, forbidden, notFound } from '../lib/http';
import { audit } from '../lib/audit';
import { getSettings } from '../lib/settings';
import { findState } from '../lib/gst';
import { BILLING_GATEWAY, createOrder, markOrderPaid, packagePrice } from './orders';
import { debitBilling } from './wallet';
import { isInDownline, registerMember } from './members';
import { allowedTypes, quoteBill, type BillType } from './officeBilling';

export const SHOP_FOR_SOURCE = 'MEMBER_FOR_OTHER';
const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);
const maskMobile = (m: string) => (m.length >= 4 ? `${'•'.repeat(Math.max(0, m.length - 4))}${m.slice(-4)}` : m);
const ref = (key: string) => `PAYFOR-${key}`;

async function payerOf(payerId: string) {
  const p = await prisma.member.findUnique({ where: { id: payerId }, include: { wallet: { select: { billingBalance: true } }, user: { select: { mobile: true } } } });
  if (!p) throw notFound('Your distributor account');
  if (p.status === 'BLOCKED' || p.status === 'TERMINATED') throw forbidden(`Your ID is ${p.status.toLowerCase()} — you cannot shop for other members`);
  return p;
}

/** The other member, as the payer may see them (no wallet, no full mobile, no address) */
export async function lookupForPayer(payerId: string, code: string) {
  const { values: s } = await getSettings();
  const mode = s.orders?.buyForOthers ?? 'ANY';
  if (mode === 'OFF') throw forbidden('Shopping for other members is switched off by the company');
  const payer = await payerOf(payerId);
  const c = code.trim().toUpperCase();
  if (c === payer.distributorCode) throw badRequest('This is your own ID — use Shop or Activate for your own orders');
  const m = await prisma.member.findUnique({ where: { distributorCode: c }, include: { user: { select: { mobile: true } } } });
  if (!m) throw notFound(`Distributor ${c}`);
  if (!m.parentId && !m.sponsorId) throw badRequest('Orders cannot be placed for the Company ID');
  const inTeam = m.sponsorId === payer.id || (await isInDownline(payer.id, m.id));
  if (mode === 'DOWNLINE' && !inTeam) throw forbidden(`${c} is not in your team. You can shop only for members of your own team.`);
  const blocked = m.status === 'BLOCKED' || m.status === 'TERMINATED';
  const addr = (m.address ?? {}) as Record<string, string>;
  return {
    id: m.id, code: m.distributorCode, name: m.fullName, mobile: maskMobile(m.user.mobile), status: m.status, packageTier: m.packageTier, blocked, inMyTeam: inTeam,
    city: addr.city ?? null, state: findState(addr.state)?.name ?? addr.state ?? null, hasAddress: !!(addr.line1 && addr.city && addr.pincode),
    types: allowedTypes(m).map((t) => (t.type === 'RETAIL' ? { ...t, allowed: false, reason: 'Retail is not offered here' } : t)),
    myBillingBalance: payer.wallet?.billingBalance ?? D(0),
  };
}

export interface ShopForInput {
  distributorCode: string;
  type: BillType;
  items?: { productId: number; qty: number }[];
  packageCode?: string;
  /** MEMBER = to the other member's address (or their pick-up), ME = to my own address */
  deliverTo: 'MEMBER' | 'ME';
}

/** Totals for the payer's screen — same calculation as the order + invoice */
export async function quoteForPayer(payerId: string, input: ShopForInput) {
  const m = await lookupForPayer(payerId, input.distributorCode);
  const payer = await payerOf(payerId);
  const myState = ((payer.address ?? {}) as Record<string, string>).state;
  const q = await quoteBill({ distributorCode: m.code, type: input.type, items: input.items, packageCode: input.packageCode, deliveryState: input.deliverTo === 'ME' ? myState : undefined });
  const total = q.totals?.grandTotal ?? D(0);
  return {
    member: { code: m.code, name: m.name }, lines: q.lines.map((l) => ({ productId: l.productId, name: l.name, qty: l.qty, gstRate: l.gstRate, gross: l.gross, bv: l.bv })),
    totals: q.totals, placeOfSupply: q.placeOfSupply, interState: q.interState, warnings: q.warnings, packageMinimum: q.packageMinimum, customProducts: q.customProducts,
    myBillingBalance: payer.wallet?.billingBalance ?? D(0), enough: D(payer.wallet?.billingBalance ?? 0).gte(total),
  };
}

const orderView = (key: string) =>
  prisma.payment.findUnique({ where: { gatewayRef: ref(key) }, select: { orderId: true } }).then((p) =>
    p ? prisma.order.findUnique({ where: { id: p.orderId }, include: { items: { include: { product: { select: { name: true } } } }, member: { select: { distributorCode: true, fullName: true } } } }) : null,
  );

/** Create + pay the order for the other member from MY Billing wallet, in one step */
export async function placeOrderFor(payerId: string, input: ShopForInput & { orderKey: string }, req: Request) {
  const again = await orderView(input.orderKey);
  if (again) return { order: again, duplicate: true };
  const m = await lookupForPayer(payerId, input.distributorCode);
  if (m.blocked) throw badRequest(`${m.code} is ${m.status.toLowerCase()} — orders cannot be placed for this ID`);
  const t = m.types.find((x) => x.type === input.type);
  if (!t?.allowed) throw badRequest(`${input.type.toLowerCase()} is not possible for ${m.code}: ${t?.reason}`);
  if (input.type === 'REPURCHASE' && !input.items?.length) throw badRequest('Add at least one product');
  if ((input.type === 'JOINING' || input.type === 'UPGRADE') && !input.packageCode) throw badRequest('Choose a package');
  const payer = await payerOf(payerId);
  const q = await quoteForPayer(payerId, input);
  if (q.warnings.length) throw badRequest(q.warnings.join('; '));
  if (!q.totals) throw badRequest('Nothing to order');
  if (!q.enough) throw badRequest(`Not enough money in your Billing wallet: ₹${q.totals.grandTotal} needed, ₹${q.myBillingBalance} available. Add fund first.`);

  // where the goods go
  const member = await prisma.member.findUniqueOrThrow({ where: { id: m.id }, include: { user: { select: { mobile: true } } } });
  const to = input.deliverTo === 'ME' ? payer : member;
  const a = (to.address ?? {}) as Record<string, string>;
  const shipping: Record<string, unknown> = a.line1
    ? { mode: 'COURIER', name: to.fullName, phone: to.user.mobile, line1: a.line1, line2: a.line2, city: a.city, state: a.state, pincode: a.pincode, deliverTo: input.deliverTo }
    : { deliverTo: input.deliverTo };
  shipping.orderedBy = `${payer.fullName} (${payer.distributorCode})`;

  const started = Date.now();
  const order = await createOrder({ memberId: m.id, type: input.type, items: input.items, packageCode: input.packageCode, shipping });
  const isNew = order.createdAt.getTime() >= started - 1000;
  if (!isNew) await prisma.order.update({ where: { id: order.id }, data: { shipping: shipping as Prisma.InputJsonValue } }); // their own unpaid joining order is re-used
  const raw = { source: SHOP_FOR_SOURCE, payerMemberId: payer.id, payerCode: payer.distributorCode, payerName: payer.fullName, orderKey: input.orderKey, deliverTo: input.deliverTo };
  try {
    const paid = await markOrderPaid(order.id, BILLING_GATEWAY, ref(input.orderKey), payer.userId, {
      raw,
      strictStock: !!(await getSettings()).values.orders?.checkCompanyStock,
      inTx: (tx, o) => debitBilling(tx, payer.id, o.grandTotal, 'ORDER_PAY', o.id, `Order ${o.orderNo} for ${m.code} (${m.name}) paid from your Billing wallet`),
    });
    if (!paid?.payments.some((p) => p.gatewayRef === ref(input.orderKey) && p.status === 'SUCCESS')) {
      const first = await orderView(input.orderKey);
      if (first) return { order: first, duplicate: true };
      throw badRequest(`Order ${order.orderNo} was just paid or changed — refresh the page`);
    }
    await audit(req, 'ORDER.PAID_FOR_OTHER', 'Order', order.id, undefined, { payer: payer.distributorCode, member: m.code, type: input.type, total: order.grandTotal, bv: order.bvTotal, deliverTo: input.deliverTo });
    await audit(req, 'WALLET.BILLING_SPEND', 'Member', payer.id, undefined, { orderId: order.id, orderNo: order.orderNo, amount: order.grandTotal, forMember: m.code });
    return { order: (await orderView(input.orderKey))!, duplicate: false };
  } catch (e) {
    if (isNew) await prisma.order.updateMany({ where: { id: order.id, status: 'PENDING_PAYMENT' }, data: { status: 'CANCELLED' } });
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      const first = await orderView(input.orderKey);
      if (first) return { order: first, duplicate: true };
    }
    throw e;
  }
}

/** Orders I paid for other members */
export async function myOrdersForOthers(payerId: string, page: number, pageSize: number, q?: string) {
  const and: Prisma.PaymentWhereInput[] = [{ raw: { path: ['source'], equals: SHOP_FOR_SOURCE } }, { raw: { path: ['payerMemberId'], equals: payerId } }];
  if (q?.trim()) {
    const t = q.trim();
    and.push({ order: { OR: [{ orderNo: { contains: t, mode: 'insensitive' } }, { invoiceNo: { contains: t, mode: 'insensitive' } }, { member: { distributorCode: { contains: t, mode: 'insensitive' } } }, { member: { fullName: { contains: t, mode: 'insensitive' } } }] } });
  }
  const where: Prisma.PaymentWhereInput = { gateway: BILLING_GATEWAY, AND: and };
  const [rows, total, sum] = await Promise.all([
    prisma.payment.findMany({
      where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * pageSize, take: pageSize,
      include: { order: { select: { id: true, orderNo: true, invoiceNo: true, type: true, status: true, grandTotal: true, bvTotal: true, paidAt: true, member: { select: { distributorCode: true, fullName: true } } } } },
    }),
    prisma.payment.count({ where }),
    prisma.payment.aggregate({ where: { ...where, status: 'SUCCESS' }, _sum: { amount: true } }),
  ]);
  return {
    items: rows.map((p) => ({ paymentId: p.id, paymentStatus: p.status, amount: p.amount, ...p.order, memberCode: p.order.member?.distributorCode, memberName: p.order.member?.fullName, deliverTo: (p.raw as Record<string, string>)?.deliverTo })),
    total, page, pageSize, totalSpent: sum._sum.amount ?? D(0),
  };
}

/** One order I paid for someone else — only the payer may open it here */
export async function myOrderForOther(payerId: string, orderId: string) {
  const by = await payerOfOrder(orderId);
  if (!by || by.memberId !== payerId) throw notFound('Order');
  const o = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      items: { include: { product: { select: { name: true, sku: true } } } },
      member: { select: { distributorCode: true, fullName: true } },
      returns: { select: { id: true, status: true, reason: true, createdAt: true } },
      payments: { where: { gateway: BILLING_GATEWAY }, select: { status: true, amount: true, createdAt: true } },
    },
  });
  if (!o) throw notFound('Order');
  const pkg = o.packageId ? await prisma.package.findUnique({ where: { id: o.packageId }, select: { name: true, code: true } }) : null;
  const ship = (o.shipping ?? {}) as Record<string, string>;
  return {
    id: o.id, orderNo: o.orderNo, invoiceNo: o.invoiceNo, type: o.type, status: o.status, createdAt: o.createdAt, paidAt: o.paidAt,
    grandTotal: o.grandTotal, subTotal: o.subTotal, gstTotal: o.gstTotal, bvTotal: o.bvTotal, package: pkg,
    member: { code: o.member?.distributorCode, name: o.member?.fullName },
    items: o.items.map((i) => ({ name: i.product.name, sku: i.product.sku, qty: i.qty, unitPrice: i.unitPrice })),
    delivery: { to: ship.deliverTo === 'ME' ? 'You' : o.member?.fullName, city: ship.city ?? null, state: ship.state ?? null, pickup: !ship.line1 },
    payment: o.payments[0] ?? null, returns: o.returns,
  };
}

/** The member who paid an order for someone else (null = the member paid it themselves / another way) */
export async function payerOfOrder(orderId: string) {
  const p = await prisma.payment.findFirst({ where: { orderId, gateway: BILLING_GATEWAY, raw: { path: ['source'], equals: SHOP_FOR_SOURCE } }, select: { raw: true } });
  const raw = (p?.raw ?? null) as Record<string, string> | null;
  return raw ? { memberId: raw.payerMemberId, code: raw.payerCode, name: raw.payerName } : null;
}

export interface JoinNewInput {
  orderKey: string;
  fullName: string;
  mobile: string;
  email?: string;
  password: string;
  /** default: me */
  sponsorCode?: string;
  side: 'LEFT' | 'RIGHT';
  gender?: 'MALE' | 'FEMALE' | 'OTHER';
  city?: string;
  state?: string;
  pincode?: string;
  packageCode: string;
  deliverTo: 'MEMBER' | 'ME';
}

/**
 * Join a NEW person: register their ID under a sponsor (me by default) and activate it with a joining package,
 * paid from MY Billing wallet. Everything is checked BEFORE the ID is created (package, price, my balance, mobile).
 * If the payment fails after registration, the new ID stays registered (not activated) and can be activated later.
 */
export async function joinNewMember(payerId: string, input: JoinNewInput, req: Request) {
  const { values: s } = await getSettings();
  const mode = s.orders?.buyForOthers ?? 'ANY';
  if (mode === 'OFF') throw forbidden('Shopping for other members is switched off by the company');
  const payer = await payerOf(payerId);
  const sponsorCode = (input.sponsorCode?.trim() || payer.distributorCode).toUpperCase();
  const sponsor = await prisma.member.findUnique({ where: { distributorCode: sponsorCode } });
  if (!sponsor || sponsor.status === 'BLOCKED' || sponsor.status === 'TERMINATED') throw badRequest(`Sponsor ID ${sponsorCode} not found or not active`);
  if (mode === 'DOWNLINE' && sponsor.id !== payer.id && !(sponsor.sponsorId === payer.id || (await isInDownline(payer.id, sponsor.id)))) throw forbidden(`Sponsor ${sponsorCode} is not in your team`);
  const pkg = await prisma.package.findUnique({ where: { code: input.packageCode }, include: { items: true } });
  if (!pkg || !pkg.isActive || pkg.isUpgrade) throw badRequest('Choose an active joining package');
  const price = (await packagePrice(pkg)).price;
  if (!price || D(price).lte(0)) throw badRequest('This package has no price yet — contact the office');
  if (D(payer.wallet?.billingBalance ?? 0).lt(price)) throw badRequest(`Not enough money in your Billing wallet: ₹${price} needed, ₹${payer.wallet?.billingBalance ?? 0} available. Add fund first.`);
  if (await prisma.user.findUnique({ where: { mobile: input.mobile } })) throw badRequest(`Mobile ${input.mobile} is already registered. If this person already has an ID, use "An existing ID" instead.`);
  if (input.email && (await prisma.user.findUnique({ where: { email: input.email } }))) throw badRequest(`Email ${input.email} is already registered`);

  let member;
  try {
    member = await registerMember({
      fullName: input.fullName.trim(), mobile: input.mobile, email: input.email || null, password: input.password, sponsorCode, side: input.side,
      gender: input.gender ?? null, address: { city: input.city ?? '', state: input.state ?? '', pincode: input.pincode ?? '' }, acceptAgreement: true, ip: req.ip ?? null,
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw badRequest('This mobile number or email is already registered');
    throw e;
  }
  await audit(req, 'MEMBER.REGISTER_BY_MEMBER', 'Member', member.id, undefined, { code: member.distributorCode, sponsor: sponsorCode, side: input.side, registeredBy: payer.distributorCode });
  try {
    const r = await placeOrderFor(payerId, { orderKey: input.orderKey, distributorCode: member.distributorCode, type: 'JOINING', packageCode: input.packageCode, deliverTo: input.deliverTo }, req);
    return { member: { code: member.distributorCode, name: member.fullName, mobile: input.mobile, sponsor: sponsorCode, side: input.side }, order: r.order, activated: true, error: null };
  } catch (e) {
    return { member: { code: member.distributorCode, name: member.fullName, mobile: input.mobile, sponsor: sponsorCode, side: input.side }, order: null, activated: false, error: (e as Error).message };
  }
}
