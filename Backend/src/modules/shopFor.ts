import { z } from 'zod';
import { createModule, memberOnly } from '../lib/openapi';
import { lookupForPayer, myOrdersForOthers, placeOrderFor, quoteForPayer } from '../services/shopFor';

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
  query: z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20) }),
  handler: ({ user, query }) => myOrdersForOthers(memberOnly(user), query.page, query.pageSize),
});
