// ARCHIVO: api/webhook.js
// Recibe notificaciones de pago de:
//   MercadoPago (Argentina):
//   - Primer pago de suscripción (type: payment, subscription_id presente)
//   - Renovaciones mensuales automáticas (type: payment)
//   - Cambios de estado de suscripción (type: subscription_preapproval)
//   PayPal (resto de los países): se distingue por el header paypal-transmission-id
//   - PAYMENT.SALE.COMPLETED (primer cobro y renovaciones)
//   - BILLING.SUBSCRIPTION.CANCELLED / SUSPENDED / EXPIRED
//
// Cambios de seguridad/robustez:
//   - Se procesa ANTES de responder (en Vercel lo que corre despues de
//     res.end() puede cortarse y el pago quedaba sin activar).
//   - Idempotencia por id de pago: los proveedores reintentan notificaciones y
//     antes cada repeticion sumaba otros 30 dias de premium.
import { MercadoPagoConfig, Payment } from 'mercadopago';
import { Redis } from '@upstash/redis';
import { reportError, paypalApi } from './_lib.js';

const mp = new MercadoPagoConfig({
  accessToken: process.env.MP_ACCESS_TOKEN,
});

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN,
});

const PAYMENT_DEDUP_TTL = 90 * 24 * 3600; // 90 dias
const THIRTY_DAYS = 30 * 24 * 60 * 60 * 1000;
const ANNUAL_DAYS = 365 * 24 * 60 * 60 * 1000;

// Suma 30 dias de Premium a la instalacion (acumula si ya tenia tiempo).
// dedupKey evita procesar dos veces el mismo pago. Devuelve false si ya estaba procesado.
async function activatePremium({ installationId, dedupKey, paymentId, amount, currency, email, subscriptionId, method, annual }) {
  // SET NX devuelve null si la key ya existia.
  const firstTime = await redis.set(dedupKey, installationId, { nx: true, ex: PAYMENT_DEDUP_TTL });
  if (!firstTime) {
    console.log('[PrecioML] Pago ya procesado, se ignora:', dedupKey);
    return false;
  }

  try {
    const payerEmail = email || null;
    const now = Date.now();

    // Leer premium existente para acumular tiempo correctamente
    const existingRaw = await redis.get('pml:premium:' + installationId);
    const existing = existingRaw
      ? (typeof existingRaw === 'string' ? JSON.parse(existingRaw) : existingRaw)
      : null;

    // Si tiene premium activo, extender desde el expiresAt actual (no desde now)
    const baseTime = (existing?.expiresAt && existing.expiresAt > now) ? existing.expiresAt : now;
    const expiresAt = baseTime + (annual ? ANNUAL_DAYS : THIRTY_DAYS);

    const premiumData = {
      premium: true,
      activatedAt: existing?.activatedAt || now,
      expiresAt,
      plan: annual ? 'annual' : 'monthly',
      method,
      lastPaymentId: paymentId,
      lastPaymentAt: now,
      amount,
      currency: currency || 'ARS',
      email: payerEmail || existing?.email || null,
      subscriptionId: subscriptionId || existing?.subscriptionId || null,
      subscriptionCancelled: false, // reset si hubo cancel previo y pagó de nuevo
    };

    const ops = [
      redis.set('pml:premium:' + installationId, JSON.stringify(premiumData)),
      redis.zadd('pml:premium:expiries', { score: expiresAt, member: installationId }),
    ];

    // Índice email → installationId (para recuperacion verificada por mail)
    if (payerEmail) {
      ops.push(redis.set('pml:premium:email:' + payerEmail.toLowerCase(), installationId));
    }

    await Promise.all(ops);

    const isRenewal = !!existing?.premium;
    console.log('[PrecioML]', isRenewal ? 'Renovación' : 'Activación', method, 'premium para:', installationId, '| vence:', new Date(expiresAt).toISOString());
    return true;
  } catch (inner) {
    // Si falló la activación, liberar la marca de idempotencia para que el
    // reintento del proveedor pueda procesar este pago de nuevo.
    await redis.del(dedupKey).catch(() => {});
    throw inner;
  }
}

// Marca la suscripcion como cancelada (no revoca el premium: expira naturalmente)
async function markCancelled(installationId) {
  if (!installationId) return;
  const existing = await redis.get('pml:premium:' + installationId);
  if (!existing) return;
  const premiumData = typeof existing === 'string' ? JSON.parse(existing) : existing;
  await redis.set(
    'pml:premium:' + installationId,
    JSON.stringify({ ...premiumData, subscriptionCancelled: true, cancelledAt: Date.now() })
  );
}

// ── PayPal ───────────────────────────────────────────────────────────────
async function handlePayPal(req, res) {
  const event = req.body || {};

  // Verificar la firma con PayPal: sin esto cualquiera podria "activar" Premium
  // mandando un POST falso. Si falta PAYPAL_WEBHOOK_ID se rechaza.
  if (!process.env.PAYPAL_WEBHOOK_ID) {
    console.error('[PrecioML] PAYPAL_WEBHOOK_ID no configurado');
    return res.status(500).end();
  }
  const type = event.event_type;
  const resource = event.resource || {};

  // 1) Firma del webhook. 2) Si la firma no pasa (p. ej. el JSON se re-serializó
  // distinto), se confirma el hecho consultando la API de PayPal con nuestras
  // credenciales: un evento falso no puede pasar esa consulta.
  let verified = false;
  try {
    const verify = await paypalApi('/v1/notifications/verify-webhook-signature', {
      method: 'POST',
      body: {
        auth_algo: req.headers['paypal-auth-algo'],
        cert_url: req.headers['paypal-cert-url'],
        transmission_id: req.headers['paypal-transmission-id'],
        transmission_sig: req.headers['paypal-transmission-sig'],
        transmission_time: req.headers['paypal-transmission-time'],
        webhook_id: process.env.PAYPAL_WEBHOOK_ID,
        webhook_event: event,
      },
    });
    verified = verify.verification_status === 'SUCCESS';
  } catch (e) {
    console.warn('[PrecioML] Verificacion de firma PayPal fallo:', e?.message);
  }

  if (type === 'PAYMENT.SALE.COMPLETED') {
    const saleId = resource.id;
    const subscriptionId = resource.billing_agreement_id;
    if (!saleId || !subscriptionId) return res.status(200).end();

    if (!verified) {
      let sale = null;
      try { sale = await paypalApi('/v1/payments/sale/' + encodeURIComponent(saleId)); } catch {}
      if (!sale || sale.state !== 'completed' || sale.billing_agreement_id !== subscriptionId) {
        console.warn('[PrecioML] Webhook PayPal no verificable, se rechaza:', saleId);
        return res.status(400).end();
      }
    } else if (resource.state && resource.state !== 'completed') {
      return res.status(200).end();
    }

    // El custom_id (installationId) vive en la suscripcion, no en el pago
    const sub = await paypalApi('/v1/billing/subscriptions/' + encodeURIComponent(subscriptionId));
    const installationId = sub.custom_id;
    if (!installationId) return res.status(200).end();

    await activatePremium({
      installationId,
      dedupKey: 'pml:payment:pp:' + saleId,
      paymentId: saleId,
      amount: Number(resource.amount?.total) || null,
      currency: resource.amount?.currency || 'USD',
      email: sub.subscriber?.email_address,
      subscriptionId,
      method: 'paypal',
      annual: !!process.env.PAYPAL_PLAN_ID_ANNUAL && sub.plan_id === process.env.PAYPAL_PLAN_ID_ANNUAL,
    });
    return res.status(200).end();
  }

  if (type === 'BILLING.SUBSCRIPTION.CANCELLED' || type === 'BILLING.SUBSCRIPTION.SUSPENDED' || type === 'BILLING.SUBSCRIPTION.EXPIRED') {
    let customId = resource.custom_id;
    if (!verified) {
      // Confirmar el estado real de la suscripcion en PayPal
      let sub = null;
      try { sub = await paypalApi('/v1/billing/subscriptions/' + encodeURIComponent(resource.id)); } catch {}
      if (!sub || !['CANCELLED', 'SUSPENDED', 'EXPIRED'].includes(sub.status)) {
        return res.status(400).end();
      }
      customId = sub.custom_id;
    }
    await markCancelled(customId);
    return res.status(200).end();
  }

  // Otros eventos (ACTIVATED, CREATED, etc.) no necesitan accion: el Premium se
  // activa con el cobro (PAYMENT.SALE.COMPLETED).
  return res.status(200).end();
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(200).end();

  try {
    if (req.headers['paypal-transmission-id']) return await handlePayPal(req, res);

    const { type, data } = req.body || {};

    // ── Manejo de cambios en la suscripción (MercadoPago) ─────────────
    if (type === 'subscription_preapproval') {
      const preapprovalId = data?.id;
      if (!preapprovalId) return res.status(200).end();

      const resp = await fetch(
        'https://api.mercadopago.com/preapproval/' + preapprovalId,
        { headers: { Authorization: 'Bearer ' + process.env.MP_ACCESS_TOKEN } }
      );
      if (!resp.ok) return res.status(200).end();
      const sub = await resp.json();

      // Si el usuario canceló la suscripción, marcarla en Redis
      // (no revocamos el premium todavía, dejamos que expire naturalmente)
      if (sub.status === 'cancelled' && sub.external_reference) {
        await markCancelled(sub.external_reference);
      }
      return res.status(200).end();
    }

    // ── Manejo de pagos (primer pago + renovaciones mensuales) ────────
    if (type !== 'payment') return res.status(200).end();

    const paymentId = data?.id;
    if (!paymentId) return res.status(200).end();

    const payment = new Payment(mp);
    let paymentData;
    try {
      paymentData = await payment.get({ id: paymentId });
    } catch (e) {
      // Pago inexistente (ej: "Simular notificación" de MP): no reintentar
      if (e?.status === 404) return res.status(200).end();
      throw e;
    }

    if (paymentData.status !== 'approved') return res.status(200).end();

    const installationId = paymentData.external_reference;
    if (!installationId) return res.status(200).end();

    let annualMp = false;
    try {
      const rec = await redis.get('pml:subscription:' + installationId);
      const recObj = rec ? (typeof rec === 'string' ? JSON.parse(rec) : rec) : null;
      annualMp = recObj?.plan === 'annual' && Number(paymentData.transaction_amount) > 5000;
    } catch { /* se trata como mensual */ }

    await activatePremium({
      installationId,
      dedupKey: 'pml:payment:' + paymentId,
      paymentId,
      amount: paymentData.transaction_amount,
      currency: 'ARS',
      email: paymentData.payer?.email,
      subscriptionId: paymentData.subscription_id,
      method: 'mercadopago',
      annual: annualMp,
    });

    return res.status(200).end();
  } catch (err) {
    console.error('[PrecioML] Webhook error:', err);
    await reportError('webhook de pagos', err?.message || JSON.stringify(err));
    // 500 => el proveedor reintenta (seguro ahora que hay idempotencia)
    return res.status(500).end();
  }
}
