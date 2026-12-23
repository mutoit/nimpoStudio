/**
 * POST /api/webhooks/stripe
 * Checkout session cobrada → order paid + license key + email.
 * Métodos diferidos: se entrega en checkout.session.async_payment_succeeded.
 */

import {
  commerceSecret,
  findOrderBySession,
  generateLicenseKey,
  isAllowedDownloadKey,
  musicStemKeysFromItem,
  newId,
  productFullKey,
  recordCustomerPurchase,
  siteBase,
  signDownloadToken,
  upsertLicense,
  upsertOrder,
  type CommerceEnv,
  type CommerceLicense,
  type CommerceOrder,
} from "../../lib/commerce";
import { findProduct } from "../../lib/products-catalog";
import { findCatalogItem, setCatalogAvailability } from "../../lib/library-catalog";
import { sendStudioMail } from "../../lib/send-mail";

type Env = CommerceEnv;

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

async function stripeVerify(
  secret: string,
  payload: string,
  sigHeader: string | null,
): Promise<boolean> {
  if (!secret || !sigHeader) return false;
  // Stripe-Signature: t=timestamp,v1=sig
  const parts = Object.fromEntries(
    sigHeader.split(",").map((p) => {
      const [k, v] = p.split("=");
      return [k?.trim(), v?.trim()];
    }),
  ) as Record<string, string>;
  const t = parts.t;
  const v1 = parts.v1;
  if (!t || !v1) return false;
  const age = Math.abs(Math.floor(Date.now() / 1000) - Number(t));
  if (!Number.isFinite(age) || age > 60 * 5) return false;
  const signed = `${t}.${payload}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signed));
  const bytes = new Uint8Array(sigBuf);
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  // constant-time compare
  if (hex.length !== v1.length) return false;
  let ok = 0;
  for (let i = 0; i < hex.length; i++) ok |= hex.charCodeAt(i) ^ v1.charCodeAt(i);
  return ok === 0;
}

export async function onRequest(context: { request: Request; env: Env }) {
  const { request, env } = context;
  if (request.method !== "POST") {
    return json({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (!env.LIBRARY_BUCKET) {
    return json({ ok: false, error: "r2_not_configured" }, 503);
  }

  const payload = await request.text();
  const whSecret = String(env.STRIPE_WEBHOOK_SECRET || "").trim();
  const sig = request.headers.get("Stripe-Signature");

  if (!whSecret || whSecret.length < 16) {
    console.error("[stripe-webhook] STRIPE_WEBHOOK_SECRET missing — refuse");
    return json(
      {
        ok: false,
        error: "webhook_not_configured",
        message: "Configura STRIPE_WEBHOOK_SECRET en Pages secrets.",
      },
      503,
    );
  }
  const valid = await stripeVerify(whSecret, payload, sig);
  if (!valid) {
    console.warn("[stripe-webhook] invalid signature");
    return json({ ok: false, error: "invalid_signature" }, 400);
  }

  let event: {
    type?: string;
    data?: { object?: Record<string, unknown> };
  };
  try {
    event = JSON.parse(payload) as typeof event;
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }

  if (
    event.type !== "checkout.session.completed" &&
    event.type !== "checkout.session.async_payment_succeeded"
  ) {
    return json({ ok: true, ignored: event.type || "unknown" });
  }

  const session = event.data?.object || {};
  const sessionId = String(session.id || "");
  if (!sessionId) return json({ ok: false, error: "missing_session" }, 400);
  const paymentStatus = String(session.payment_status || "");
  if (paymentStatus !== "paid" && paymentStatus !== "no_payment_required") {
    return json({ ok: true, ignored: "payment_pending", paymentStatus });
  }

  const existing = await findOrderBySession(env.LIBRARY_BUCKET, sessionId);
  if (existing?.status === "paid") {
    return json({ ok: true, duplicate: true, orderId: existing.id });
  }

  const meta = (session.metadata || {}) as Record<string, string>;
  const kindRaw = String(meta.kind || "").toLowerCase();
  const ref = String(session.client_reference_id || "");
  const isMusic =
    kindRaw === "music" || ref.startsWith("music:") || Boolean(meta.workSlug);

  let productSlug = String(
    meta.productSlug || meta.workSlug || (ref.startsWith("music:") ? ref.slice(6) : ref) || "",
  ).trim();
  const email = String(
    session.customer_details &&
      typeof session.customer_details === "object" &&
      (session.customer_details as { email?: string }).email
      ? (session.customer_details as { email?: string }).email
      : session.customer_email || "",
  )
    .toLowerCase()
    .trim();

  if (!productSlug || !email) {
    console.warn("[stripe-webhook] missing slug/email", productSlug, email);
    return json({ ok: false, error: "missing_fields" }, 400);
  }

  const planId = String(meta.planId || (isMusic ? "master" : "standard"));
  const planName = String(meta.planName || (isMusic ? "Master" : "Standard"));
  const amountTotal = session.amount_total != null ? Number(session.amount_total) / 100 : null;
  const licenseKey = generateLicenseKey();
  const orderId = newId("ord");
  const now = new Date().toISOString();

  let productName = String(meta.productName || productSlug);
  let fullKey: string | null = null;
  let includeStems = false;
  let stemKeys: string[] = [];
  let orderKind: "software" | "music" = "software";
  let exclusiveNote: string | null = null;

  if (isMusic) {
    orderKind = "music";
    const item = await findCatalogItem(env.LIBRARY_BUCKET, productSlug);
    productName = String(item?.title || meta.productName || productSlug);
    const mk = String(item?.masterKey || meta.fullKey || "").trim();
    fullKey = isAllowedDownloadKey(mk) ? mk : null;
    includeStems =
      meta.includeStems === "1" ||
      planId === "master_stems" ||
      planId === "full";
    stemKeys = includeStems ? musicStemKeysFromItem(item) : [];

    // Antes de guardar el pedido: si falla, Stripe reintenta el aviso completo.
    const codes = String(meta.lineCodes || "").split(",");
    if (item && codes.some((c) => c.startsWith("exclusive_") || c.startsWith("buyout"))) {
      const before = String(item.availability || "available");
      const after = codes.includes("remove_from_catalog") ? "off_catalog" : "sold_exclusive";
      if (before === "available" || before === "reserved") {
        await setCatalogAvailability(env.LIBRARY_BUCKET, item, after);
        exclusiveNote = `Exclusiva: obra marcada como ${after}`;
      } else {
        exclusiveNote = `REVISAR: exclusiva cobrada sobre una obra que ya estaba ${before}`;
      }
    }
  } else {
    const product = await findProduct(env.LIBRARY_BUCKET, productSlug);
    productName = product?.name || meta.productName || productSlug;
    fullKey =
      productFullKey(
        { slug: productSlug, fullKey: product?.fullKey || meta.fullKey },
        meta.fullKey,
      ) || null;
  }

  const order: CommerceOrder = {
    id: orderId,
    email,
    productSlug,
    productName,
    planId,
    planName,
    amountEur: amountTotal,
    currency: String(session.currency || "eur").toLowerCase(),
    status: "paid",
    stripeSessionId: sessionId,
    stripePaymentIntent: session.payment_intent
      ? String(session.payment_intent)
      : undefined,
    licenseKey,
    fullKey,
    createdAt: existing?.createdAt || now,
    paidAt: now,
    kind: orderKind,
    includeStems: orderKind === "music" ? includeStems : undefined,
    stemKeys: orderKind === "music" && stemKeys.length ? stemKeys : undefined,
  };

  const license: CommerceLicense = {
    key: licenseKey,
    orderId,
    productSlug,
    email,
    planId,
    seats: 1,
    activations: [],
    revoked: false,
    createdAt: now,
  };

  await upsertOrder(env.LIBRARY_BUCKET, order);
  await upsertLicense(env.LIBRARY_BUCKET, license);
  await recordCustomerPurchase(env.LIBRARY_BUCKET, email, productSlug, now);

  const secret = commerceSecret(env);
  const base = siteBase(env, request);
  const exp = Math.floor(Date.now() / 1000) + 60 * 60 * 72;
  let downloadUrl = "";
  const stemLinks: string[] = [];

  if (secret && fullKey) {
    try {
      const token = await signDownloadToken(secret, {
        slug: productSlug,
        key: licenseKey,
        fileKey: fullKey,
        exp,
      });
      downloadUrl = `${base}/api/download?token=${encodeURIComponent(token)}`;
    } catch (e) {
      console.warn("[stripe-webhook] sign master fail", e);
    }
  }
  if (secret && orderKind === "music" && stemKeys.length) {
    for (const sk of stemKeys.slice(0, 24)) {
      try {
        const token = await signDownloadToken(secret, {
          slug: productSlug,
          key: licenseKey,
          fileKey: sk,
          exp,
        });
        const name = sk.split("/").pop() || "stem.wav";
        stemLinks.push(`${name}: ${base}/api/download?token=${encodeURIComponent(token)}`);
      } catch {
        /* skip bad key */
      }
    }
  }

  const accountUrl = `${base}/es/cuenta/`;
  const text =
    orderKind === "music"
      ? [
          `Gracias por tu licencia musical — Nimpo 3D Studio`,
          "",
          `Obra: ${order.productName}`,
          `Pack: ${planName}`,
          amountTotal != null
            ? `Importe: ${amountTotal} ${order.currency.toUpperCase()}`
            : null,
          "",
          `Referencia: ${licenseKey}`,
          "",
          downloadUrl
            ? `Master (72 h, o re-descarga en tu cuenta):\n${downloadUrl}`
            : "Master: disponible en tu cuenta cuando el archivo esté en R2.",
          stemLinks.length
            ? `\nStems HQ:\n${stemLinks.map((l) => `  · ${l}`).join("\n")}`
            : includeStems
              ? "\nStems: incluidos en el pedido — re-descarga desde tu cuenta."
              : null,
          "",
          `Cuenta: ${accountUrl}`,
          "Usa este email (magic link) para re-descargar.",
          "",
          "— Nimpo 3D Studio",
          "contacto@nimpo3dstudio.com",
        ]
          .filter((x) => x != null)
          .join("\n")
      : [
          `Gracias por tu compra — Nimpo 3D Studio`,
          "",
          `Producto: ${order.productName}`,
          `Plan: ${planName}`,
          amountTotal != null
            ? `Importe: ${amountTotal} ${order.currency.toUpperCase()}`
            : null,
          "",
          `Tu licencia: ${licenseKey}`,
          "",
          downloadUrl
            ? `Descarga (72 h, o re-descarga desde tu cuenta):\n${downloadUrl}`
            : "La descarga estará disponible en tu cuenta cuando el estudio suba el build full.",
          "",
          `Cuenta (magic link): ${accountUrl}`,
          "Introduce este email para ver pedidos y re-descargar.",
          "",
          "— Nimpo 3D Studio",
          "contacto@nimpo3dstudio.com",
        ]
          .filter((x) => x != null)
          .join("\n");

  const mail = await sendStudioMail(env, {
    to: [email],
    subject:
      orderKind === "music"
        ? `Licencia musical ${order.productName} — ${licenseKey}`
        : `Licencia ${order.productName} — ${licenseKey}`,
    text,
  });

  await sendStudioMail(env, {
    to: [String(env.QUOTE_TO_EMAIL || "contacto@nimpo3dstudio.com").trim()],
    subject: `[Venta${orderKind === "music" ? " música" : ""}] ${order.productName} — ${email}`,
    text: [
      `Pedido ${orderId}`,
      `Kind: ${orderKind}`,
      `Email: ${email}`,
      `Producto/obra: ${order.productName} (${productSlug})`,
      `Plan: ${planName}`,
      `Key: ${licenseKey}`,
      `Master: ${fullKey || "—"}`,
      `Stems: ${stemKeys.length}`,
      `Stripe session: ${sessionId}`,
      `Mail cliente: ${mail.ok ? "ok" : mail.error}`,
      ...(exclusiveNote ? [exclusiveNote] : []),
    ].join("\n"),
  });

  console.log(
    "[stripe-webhook] paid",
    JSON.stringify({
      orderId,
      kind: orderKind,
      productSlug,
      email,
      licenseKey,
      mailed: mail.ok,
      stems: stemKeys.length,
    }),
  );

  return json({
    ok: true,
    orderId,
    licenseKey,
    kind: orderKind,
    mailed: mail.ok,
  });
}
