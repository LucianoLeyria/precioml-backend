// ARCHIVO: api/create-preference.js
// Crea una suscripción mensual automática con MercadoPago PreApproval
// POST /api/create-preference  { installationId: "uuid", email: "..." }
import { MercadoPagoConfig, PreApproval } from 'mercadopago';
import { Redis } from '@upstash/redis';
import { reportError, paypalApi, paypalConfigured } from './_lib.js';

const mp = new MercadoPagoConfig({
  accessToken: process.env.MP_ACCESS_TOKEN,
});

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN,
});

// URL pública del backend (para el back_url de MercadoPago). En el nuevo hosting
// se define con la variable PUBLIC_URL.
const BASE = process.env.PUBLIC_URL || 'https://precioml-backend.vercel.app';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { installationId, email } = req.body || {};
  if (!installationId || installationId.length < 10) {
    return res.status(400).json({ error: 'installationId inválido' });
  }

  // MercadoPago exige payer_email para crear la suscripción.
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(email || '')) || String(email).length > 200) {
    return res.status(400).json({ error: 'email_required' });
  }

  // Si ya tiene premium activo, no crear nueva suscripción
  const existing = await redis.get('pml:premium:' + installationId);
  if (existing) {
    const data = typeof existing === 'string' ? JSON.parse(existing) : existing;
    const now = Date.now();
    if (data.premium && data.expiresAt && data.expiresAt > now) {
      return res.status(200).json({ alreadyPremium: true });
    }
  }

  // Fuera de Argentina se cobra con PayPal (suscripción mensual en USD).
  // La extensión 2.3.0 manda provider ('paypal' o 'mercadopago'). Las versiones
  // viejas no lo mandan: ahí se decide por el país de la conexión (Vercel).
  const country = String(req.headers['x-vercel-ip-country'] || '').toUpperCase();
  const provider = req.body?.provider;
  // Regla: MercadoPago (cuenta argentina) solo para conexiones de Argentina.
  // Cualquier otro país → PayPal, aunque la extensión pida mercadopago.
  const wantsPaypal = provider === 'paypal' ||
    (country && country !== 'AR' && paypalConfigured());

  const annual = req.body?.plan === 'annual';

  async function paypalCheckout() {
    if (!paypalConfigured()) return res.status(503).json({ error: 'paypal_not_configured' });
    if (annual && !process.env.PAYPAL_PLAN_ID_ANNUAL) return res.status(503).json({ error: 'annual_not_configured' });
    try {
      const sub = await paypalApi('/v1/billing/subscriptions', {
        method: 'POST',
        body: {
          plan_id: annual ? process.env.PAYPAL_PLAN_ID_ANNUAL : process.env.PAYPAL_PLAN_ID,
          custom_id: installationId, // vuelve en el webhook para saber a quién activar
          // No se manda subscriber.email_address: PayPal lo ata a una cuenta concreta.
          application_context: {
            brand_name: 'PrecioML',
            user_action: 'SUBSCRIBE_NOW',
            shipping_preference: 'NO_SHIPPING',
            return_url: BASE + '/api/premium-result?status=success',
            cancel_url: BASE + '/api/premium-result?status=failure',
          },
        },
      });
      const approve = (sub.links || []).find(l => l.rel === 'approve');
      if (!approve?.href) throw new Error('PayPal no devolvió link de aprobación');
      await redis.set(
        'pml:subscription:' + installationId,
        JSON.stringify({ provider: 'paypal', plan: annual ? 'annual' : 'monthly', preapprovalId: sub.id, createdAt: Date.now(), email }),
        { ex: 400 * 24 * 3600 }
      );
      return res.status(200).json({ checkoutUrl: approve.href, preapprovalId: sub.id, provider: 'paypal' });
    } catch (err) {
      console.error('[PrecioML] PayPal subscription error:', err);
      await reportError('checkout PayPal', `${err?.message || JSON.stringify(err)} | mail: ${email} | instalacion: ${String(installationId).slice(0, 8)}`);
      return res.status(500).json({ error: 'Error creando suscripción' });
    }
  }

  if (wantsPaypal) return paypalCheckout();

  try {
    const preApproval = new PreApproval(mp);
    const result = await preApproval.create({
      body: {
        reason: 'PrecioML Premium - Historial y alertas de precios', // MP: max 60 caracteres
        external_reference: installationId,
        payer_email: email || undefined,
        auto_recurring: {
          frequency: annual ? 12 : 1,
          frequency_type: 'months',
          transaction_amount: annual ? Number(process.env.MP_ANNUAL_ARS || 20000) : 2000,
          currency_id: 'ARS',
        },
        back_url: BASE + '/api/premium-result?status=success',
        status: 'pending',
      },
    });

    // Guardar el preapproval_id para poder gestionar la suscripción después
    await redis.set(
      'pml:subscription:' + installationId,
      JSON.stringify({ preapprovalId: result.id, plan: annual ? 'annual' : 'monthly', createdAt: Date.now(), email: email || null }),
      { ex: 400 * 24 * 3600 }
    );

    return res.status(200).json({
      checkoutUrl: result.init_point,
      sandboxUrl: result.sandbox_init_point,
      preapprovalId: result.id,
    });
  } catch (err) {
    console.error('[PrecioML] PreApproval error:', err);
    // Cuenta de MercadoPago de otro país (p. ej. México) → cobrar con PayPal.
    if (/different site/i.test(String(err?.message || '')) && paypalConfigured()) {
      return paypalCheckout();
    }
    await reportError('checkout (crear suscripcion)', `${err?.message || JSON.stringify(err)} | mail: ${email} | instalacion: ${String(installationId).slice(0, 8)}`);
    return res.status(500).json({ error: 'Error creando suscripción' });
  }
}
