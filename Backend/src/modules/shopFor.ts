import { z } from 'zod';
import { createModule, memberOnly } from '../lib/openapi';
import { joinNewMember, lookupForPayer, myOrderForOther, myOrdersForOthers, placeOrderFor, quoteForPayer } from '../services/shopFor';

/** Member: shop / place an order for ANOTHER member's ID, paid from my Billing wallet */
export const shopFor = createModule('/shop-for', 'Shop for another member');

const Base = z.object({
  distributorCode: z.string().trim().min(3).max(20),
  type: z.enum(['JOINING', 'UPGRADE', 'REPURCHASE']),
  items: z.array(z.object({ productId: z.number().int(), qty: z.number().int().min(1).max(999) })).max(50).optional(),
  packageCode: z.string().optional(),
  deliverTo: z.enum(['MEMBER', 'ME']).default('MEMBER'),
});

shopFor.get('/member/:code', {
  summary: 'The member I want to shop for: name, status, package, the order types possible (no wallet or contact details)',
  handler: ({ user, params }) => lookupForPayer(memberOnly(user), params.code),
});

shopFor.post('/quote', {
  summary: 'Totals before ordering (GST per rate, BV) and whether my Billing wallet is enough',
  body: Base,
  handler: ({ user, body }) => quoteForPayer(memberOnly(user), body),
});

shopFor.post('/orders', {
  summary: 'Place and pay the order for the other member from MY Billing wallet (one step). The same orderKey twice returns the first order.',
  body: Base.extend({ orderKey: z.string().uuid() }),
  handler: ({ user, body, req }) => placeOrderFor(memberOnly(user), body, req),
});

shopFor.get('/orders', {
  summary: 'Orders I paid for other members',
  query: z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20), q: z.string().trim().max(60).optional() }),
  handler: ({ user, query }) => myOrdersForOthers(memberOnly(user), query.page, query.pageSize, query.q),
});

shopFor.get('/orders/:id', {
  summary: 'One order I paid for another member: products, delivery, status, returns',
  handler: ({ user, params }) => myOrderForOther(memberOnly(user), params.id),
});

shopFor.post('/new-member', {
  summary: 'Join a NEW person: register their ID (sponsor = me by default) and activate it with a joining package paid from MY Billing wallet',
  body: z.object({
    orderKey: z.string().uuid(),
    fullName: z.string().trim().min(3).max(100),
    mobile: z.string().regex(/^[6-9]\d{9}$/, 'Enter a valid 10-digit Indian mobile number'),
    email: z.string().email().optional().or(z.literal('')),
    password: z.string().min(8).regex(/[A-Z]/, 'needs a capital letter').regex(/[0-9]/, 'needs a number'),
    sponsorCode: z.string().trim().max(20).optional(),
    side: z.enum(['LEFT', 'RIGHT']),
    gender: z.enum(['MALE', 'FEMALE', 'OTHER']).optional(),
    city: z.string().max(60).optional(),
    state: z.string().max(60).optional(),
    pincode: z.string().regex(/^\d{6}$/, 'PIN code must be 6 digits').optional().or(z.literal('')),
    packageCode: z.string().min(1),
    deliverTo: z.enum(['MEMBER', 'ME']).default('ME'),
    acceptAgreement: z.literal(true, { errorMap: () => ({ message: 'The new member must accept the distributor agreement' }) }),
  }),
  handler: ({ user, body, req }) => joinNewMember(memberOnly(user), { ...body, email: body.email || undefined, pincode: body.pincode || undefined }, req),
});
