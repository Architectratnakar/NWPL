import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { z } from 'zod';

/**
 * Loads Backend/.env reliably on every OS:
 *  - always from the Backend folder (not from wherever the command was started)
 *  - repairs files saved as UTF-16 by Windows PowerShell / Notepad (rewrites them as UTF-8)
 *  - removes a UTF-8 BOM
 *  - prints a clear diagnosis when something is missing
 */
const BACKEND_DIR = path.resolve(__dirname, '..', '..');
const ENV_FILE = path.join(BACKEND_DIR, '.env');

function readEnvFile(): { found: boolean; note?: string } {
  if (!fs.existsSync(ENV_FILE)) {
    const txt = ENV_FILE + '.txt';
    if (fs.existsSync(txt)) return { found: false, note: `Found "${txt}". Rename it to ".env" (Windows added .txt).` };
    return { found: false, note: `No file at ${ENV_FILE}` };
  }
  let buf = fs.readFileSync(ENV_FILE);
  let note: string | undefined;
  const utf16le = (buf[0] === 0xff && buf[1] === 0xfe) || (buf.length > 3 && buf[1] === 0x00 && buf[3] === 0x00);
  const utf16be = buf[0] === 0xfe && buf[1] === 0xff;
  if (utf16le || utf16be) {
    let text = utf16be ? Buffer.from(buf).swap16().toString('utf16le') : buf.toString('utf16le');
    text = text.replace(/^﻿/, '');
    fs.writeFileSync(ENV_FILE, text, 'utf8'); // repair so Prisma CLI can read it too
    buf = Buffer.from(text, 'utf8');
    note = '.env was saved as UTF-16 (PowerShell/Notepad). It has been converted to UTF-8 automatically.';
  }
  const text = buf.toString('utf8').replace(/^﻿/, '');
  const parsed = dotenv.parse(text);
  for (const [k, v] of Object.entries(parsed)) if (process.env[k] === undefined) process.env[k] = v;
  return { found: true, note };
}

const loaded = readEnvFile();
if (loaded.note) console.warn(`⚠️  ${loaded.note}`);

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(4000),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  // one or more allowed Frontend origins, comma-separated
  WEB_ORIGIN: z.string().default('http://localhost:5173'),
  JWT_ACCESS_SECRET: z.string().min(8),
  JWT_REFRESH_SECRET: z.string().min(8),
  ACCESS_TOKEN_MINUTES: z.coerce.number().default(15),
  REFRESH_TOKEN_DAYS: z.coerce.number().default(7),
  ENCRYPTION_SECRET: z.string().min(8),
  UPLOAD_DIR: z.string().default('uploads'),
  COOKIE_SAMESITE: z.enum(['lax', 'strict', 'none']).default('lax'),
  /** DEMO "Pay now" marks an order paid WITHOUT taking money. Never true on the live site. */
  DEMO_PAYMENTS: z
    .string()
    .default('true')
    .transform((v) => v.trim().toLowerCase() === 'true'),
  /** Only for a staging copy that runs with NODE_ENV=production: allow DEMO_PAYMENTS=true anyway */
  ALLOW_DEMO_PAYMENTS_IN_PRODUCTION: z
    .string()
    .default('false')
    .transform((v) => v.trim().toLowerCase() === 'true'),

  // ---- Online payment gateway (members' "Pay now") ----
  /** razorpay = live online payments · demo = demo button (needs DEMO_PAYMENTS=true) · none = Billing wallet only */
  PAYMENT_GATEWAY: z.enum(['razorpay', 'demo', 'none']).default('demo'),
  RAZORPAY_KEY_ID: z.string().trim().default(''),
  RAZORPAY_KEY_SECRET: z.string().trim().default(''),
  RAZORPAY_WEBHOOK_SECRET: z.string().trim().default(''),
  /** only for tests (a mock Razorpay); leave empty */
  RAZORPAY_API_BASE: z.string().trim().default('https://api.razorpay.com/v1'),
  /** shown in the Razorpay checkout window */
  PAYMENT_BRAND_NAME: z.string().default('Navarth Wellness'),

  // ---- Billing wallet: move earlier admin credits out of the Income wallet when the server starts ----
  AUTO_MOVE_ADJUSTMENTS: z
    .string()
    .default('true')
    .transform((v) => v.trim().toLowerCase() !== 'false'),
  // ---- Super Admin login OTP ----
  // OFF by default: the Super Admin signs in with ID + password only.
  // Set SUPER_ADMIN_OTP=true to require the SMS OTP again (the OTP code and OtpCode table are kept).
  SUPER_ADMIN_OTP: z
    .string()
    .default('false')
    .transform((v) => v.trim().toLowerCase() === 'true'),
  /** Where the Super Admin OTP is sent. Empty = the Super Admin's own registered mobile. */
  SUPER_ADMIN_OTP_MOBILE: z.string().trim().default(''),
  OTP_EXPIRY_MINUTES: z.coerce.number().int().min(1).max(30).default(5),

  // ---- SMS gateway ----
  /** console = OTP is printed in the server log (development). fast2sms / msg91 / twilio send a real SMS. */
  SMS_PROVIDER: z.enum(['console', 'fast2sms', 'msg91', 'twilio']).default('console'),
  SMS_API_KEY: z.string().default(''),          // Fast2SMS API key / MSG91 authkey
  SMS_SENDER_ID: z.string().default(''),        // DLT sender id (Fast2SMS DLT route)
  SMS_TEMPLATE_ID: z.string().default(''),      // DLT template / MSG91 OTP template id
  TWILIO_ACCOUNT_SID: z.string().default(''),
  TWILIO_AUTH_TOKEN: z.string().default(''),
  TWILIO_FROM: z.string().default(''),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('\n❌ Backend settings are missing or invalid.');
  console.error(`   Looked for: ${ENV_FILE}  →  ${loaded.found ? 'file found' : 'FILE NOT FOUND'}`);
  if (loaded.found) {
    const keys = Object.keys(dotenv.parse(fs.readFileSync(ENV_FILE, 'utf8').replace(/^﻿/, '')));
    console.error(`   Keys read from the file: ${keys.length ? keys.join(', ') : '(none — the file is empty or not saved)'}`);
  }
  console.error('   Problems:', parsed.error.flatten().fieldErrors);
  console.error('   Fix: copy Backend/.env.example to Backend/.env, set DATABASE_URL, save the file, run again.\n');
  process.exit(1);
}
export const env = parsed.data;

// Safety: the demo "Pay now" gives IDs and products away for free — refuse to run it on the live site.
if (env.NODE_ENV === 'production' && env.DEMO_PAYMENTS && !env.ALLOW_DEMO_PAYMENTS_IN_PRODUCTION) {
  console.error('\n❌ DEMO_PAYMENTS=true is not allowed when NODE_ENV=production: the demo "Pay now" marks orders paid without taking any money.');
  console.error('   Fix: set DEMO_PAYMENTS=false (Render → Backend → Environment). For live online payments also set PAYMENT_GATEWAY=razorpay and the Razorpay keys.');
  console.error('   (Only for a test copy: ALLOW_DEMO_PAYMENTS_IN_PRODUCTION=true lets it start anyway.)\n');
  process.exit(1);
}
if (env.PAYMENT_GATEWAY === 'razorpay' && (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET)) {
  console.warn('⚠️  PAYMENT_GATEWAY=razorpay but RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are empty — online "Pay now" is switched off until they are set.');
}
if (env.PAYMENT_GATEWAY === 'razorpay' && !env.RAZORPAY_WEBHOOK_SECRET) {
  console.warn('⚠️  RAZORPAY_WEBHOOK_SECRET is empty — payments where the member closes the page before returning are only found by "Check with Razorpay".');
}
