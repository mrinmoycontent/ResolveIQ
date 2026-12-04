import type { Env, Order, Analysis } from "./types";

type ResolveIQEnv = Env & {
  WHATSAPP_ACCESS_TOKEN?: string;
  WHATSAPP_PHONE_NUMBER_ID?: string;
  WHATSAPP_BUSINESS_ACCOUNT_ID?: string;
  WHATSAPP_VERIFY_TOKEN?: string;
  WHATSAPP_APP_SECRET?: string;
};

type ChatMessage = {
  role: "user" | "assistant";
  content: string;
};

type WhatsAppTextMessage = {
  id?: string;
  from?: string;
  type?: string;
  text?: { body?: string };
  button?: { text?: string };
  interactive?: {
    button_reply?: { title?: string };
    list_reply?: { title?: string };
  };
};

type WhatsAppWebhookPayload = {
  object?: string;
  entry?: Array<{
    id?: string;
    changes?: Array<{
      field?: string;
      value?: {
        messages?: WhatsAppTextMessage[];
      };
    }>;
  }>;
};

const WHATSAPP_GRAPH_API_VERSION = "v27.0";
const WHATSAPP_WEBHOOK_PATH = "/webhooks/whatsapp";

const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

function textResponse(value: string, status = 200): Response {
  return new Response(value, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function extractOrderNumber(
  message: string,
  previous?: string | null
): string | null {
  const normalizedMessage = message
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, "-");

  const match = normalizedMessage
    .toUpperCase()
    .match(/(?:^|[^A-Z0-9])ORD\s*-\s*(\d{3,})(?!\d)/);

  const extracted = match?.[1] ? `ORD-${match[1]}` : null;

  const previousNormalized = previous
    ?.normalize("NFKC")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, "-")
    .replace(/\s+/g, "")
    .toUpperCase() ?? null;

  return extracted ?? previousNormalized;
}

function detectIntent(message: string): string {
  const m = message.toLowerCase();

  if (/charged twice|duplicate charge|double charge|charged two times/.test(m))
    return "Payment Issue";

  if (/return|replacement|wrong product|wrong item/.test(m))
    return "Return/Replacement";

  if (/refund|money back/.test(m))
    return "Refund";

  if (/where is my order|track|tracking|order status|delivery/.test(m))
    return "Order Tracking";

  if (/human|agent|representative|real person/.test(m))
    return "Human Support";

  if (/price|feature|product information/.test(m))
    return "Product Information";

  return "General FAQ";
}

function urgencyFor(
  message: string,
  intent: string
): "Low" | "Medium" | "High" {
  const m = message.toLowerCase();

  if (
    intent === "Payment Issue" ||
    intent === "Human Support" ||
    /dispute|very late|two weeks|not arrived/.test(m)
  ) {
    return "High";
  }

  if (intent === "Refund" || intent === "Return/Replacement")
    return "Medium";

  return "Low";
}

function isPastDate(dateValue: string | null | undefined): boolean {
  if (!dateValue || !/^\d{4}-\d{2}-\d{2}$/.test(dateValue)) {
    return false;
  }

  const today = new Date().toISOString().slice(0, 10);
  return dateValue < today;
}

async function getOrder(
  db: D1Database,
  orderNumber: string | null
): Promise<Order | null> {
  if (!orderNumber) return null;

  return db
    .prepare(
      "SELECT * FROM orders WHERE UPPER(TRIM(order_number)) = ? LIMIT 1"
    )
    .bind(orderNumber.trim().toUpperCase())
    .first<Order>();
}

function makeSafeResponse(input: {
  intent: string;
  orderNumber: string | null;
  order: Order | null;
  orderFound: boolean | null;
  deliveryOverdue: boolean;
}): string {
  const order = input.order;
  const orderLabel = input.orderNumber ?? "your order";

  const orderStatus = String(order?.order_status ?? "")
    .trim()
    .toLowerCase();

  const refundStatus = String(order?.refund_status ?? "")
    .trim()
    .toLowerCase();

  const paymentStatus = String(order?.payment_status ?? "")
    .trim()
    .toLowerCase();

  if (
    order &&
    orderStatus === "return requested" &&
    refundStatus === "refund pending"
  ) {
    return `Your return request for order ${orderLabel} has been recorded, and the current refund status is Pending. The return procedure has not been verified in the available order record, so please confirm the instructions with support before sending the item back.`;
  }

  if (input.intent === "Payment Issue" && order) {
    const refund = order.refund_status
      ? ` The recorded refund status is ${order.refund_status}.`
      : "";

    const paymentNote = paymentStatus.includes("duplicate charge")
      ? "Our records show a duplicate charge."
      : "Your payment concern requires review.";

    return `${paymentNote} Your order ${orderLabel} requires human review.${refund} The available order record does not confirm that an investigation has started or that a refund has been approved.`;
  }

  if (input.deliveryOverdue && order) {
    return `Your order ${orderLabel} was shipped, but its expected delivery date of ${order.expected_delivery} has passed. We understand your concern. This shipment requires support review so its current status can be verified.`;
  }

  if (!input.orderNumber && input.orderFound === null) {
    return "Please share your order number so I can check the available order details.";
  }

  if (input.orderFound === false) {
    return `I could not find order ${orderLabel} in the available records. Please check the order number and try again.`;
  }

  if (order) {
    return `I found order ${orderLabel}. Its recorded status is ${order.order_status}. The available order record does not provide enough verified information to confirm the next step, so this request needs support review.`;
  }

  return "I can help with this request, but I do not have enough verified information to confirm the next step. Please check the details with support.";
}

async function groqDraft(
  env: ResolveIQEnv,
  input: {
    message: string;
    intent: string;
    urgency: string;
    orderNumber: string | null;
    order: Order | null;
    orderFound: boolean | null;
    deliveryOverdue: boolean;
    history: ChatMessage[];
  }
): Promise<string> {
  const orderStatus = String(input.order?.order_status ?? "")
    .trim()
    .toLowerCase();

  const refundStatus = String(input.order?.refund_status ?? "")
    .trim()
    .toLowerCase();

  const pendingReturnRefund =
    Boolean(input.order) &&
    orderStatus === "return requested" &&
    refundStatus === "refund pending";

  if (
    pendingReturnRefund &&
    ["Return/Replacement", "Refund"].includes(input.intent)
  ) {
    return makeSafeResponse(input);
  }

  if (input.intent === "Payment Issue" && input.order) {
    return makeSafeResponse(input);
  }

  const fallback = () => makeSafeResponse(input);

  if (!env.GROQ_API_KEY) return fallback();

  const system = `
You are ResolveIQ, an AI-powered e-commerce customer support assistant.

Draft concise, natural customer support replies using only verified order information.

STRICT RULES:

1. Never invent order numbers, customer details, payment details, refund status, tracking numbers, delivery dates, company policies or timelines.
2. If the order is not found, ask the customer to verify the order number.
3. Never claim a refund was processed unless the record confirms it.
4. Never claim an agent was contacted or an investigation started.
5. Payment disputes and duplicate charges require human review.
6. Never claim to have sent a WhatsApp message.
7. Never promise a refund will be approved, processed or completed.
8. Never promise a future update or unverified refund timeline.
9. Never invent return instructions, labels, pickup arrangements or return addresses.
10. Never use an ordinary delivery tracking number as a return label.
11. If return instructions are unavailable, ask the customer to confirm them with support before sending the item.
12. If deliveryOverdue is true, state that the recorded expected delivery date has passed and that the case requires review.
13. Do not invent a new delivery date.
14. Use 1-4 short sentences.
15. No email greetings or sign-offs.
16. The response is a draft for human support review when appropriate.

Verified context:
- Customer message: ${input.message}
- Intent: ${input.intent}
- Urgency: ${input.urgency}
- Order number: ${input.orderNumber ?? "Not provided"}
- Order found: ${input.orderFound === null ? "Not applicable" : input.orderFound}
- Delivery overdue: ${input.deliveryOverdue}
- Verified order record: ${JSON.stringify(input.order)}
`;

  const payload = {
    model: "openai/gpt-oss-120b",
    temperature: 0.2,
    max_tokens: 250,
    messages: [
      {
        role: "system" as const,
        content: system,
      },
      ...input.history.slice(-6),
      {
        role: "user" as const,
        content: JSON.stringify({
          customerMessage: input.message,
          detectedIntent: input.intent,
          urgency: input.urgency,
          orderNumber: input.orderNumber,
          orderFound: input.orderFound,
          deliveryOverdue: input.deliveryOverdue,
          verifiedOrderRecord: input.order,
        }),
      },
    ],
  };

  try {
    const response = await fetch(
      "https://api.groq.com/openai/v1/chat/completions",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.GROQ_API_KEY}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
      }
    );

    if (!response.ok) {
      console.error("Groq API returned status:", response.status);
      return fallback();
    }

    const data = (await response.json()) as {
      choices?: Array<{
        message?: {
          content?: string;
        };
      }>;
    };

    const draft = data.choices?.[0]?.message?.content?.trim();

    if (!draft) return fallback();

    const incompleteEnding =
      /\b(and|or|but|as|with|to|for|of|the|a|an|we|our|have|has|will|when|once)\s*[,;:]?\s*$/i.test(
        draft
      );

    const unsupportedPromise =
      /\b(we(?:'ll| will) update you|we will keep you updated|as soon as we have|refund will be issued|will have our team review|our team will investigate|investigation has started|process the refund as soon as possible)\b/i.test(
        draft
      );

    return incompleteEnding || unsupportedPromise ? fallback() : draft;
  } catch (error) {
    console.error("Groq request failed; using safe fallback:", error);
    return fallback();
  }
}

async function handleAnalyze(
  request: Request,
  env: ResolveIQEnv
): Promise<Response> {
  let body: {
    message?: string;
    conversationId?: string;
    customerKey?: string;
  };

  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON request." }, 400);
  }

  const message = String(body.message ?? "").trim();

  if (!message) {
    return json({ error: "Enter a customer message." }, 400);
  }

  if (message.length > 5000) {
    return json(
      { error: "Message is too long. Maximum 5,000 characters." },
      400
    );
  }

  const conversationId =
    String(body.conversationId ?? "").trim() || crypto.randomUUID();

  const customerKey =
    String(body.customerKey ?? conversationId).trim() || conversationId;

  const existing = await env.DB.prepare(
    `SELECT messages_json, last_order_number
     FROM conversations
     WHERE id = ?`
  )
    .bind(conversationId)
    .first<{
      messages_json: string;
      last_order_number: string | null;
    }>();

  let history: ChatMessage[] = [];

  try {
    history = existing?.messages_json
      ? (JSON.parse(existing.messages_json) as ChatMessage[])
      : [];
  } catch {
    history = [];
  }

  const orderNumber = extractOrderNumber(
    message,
    existing?.last_order_number
  );

  const intent = detectIntent(message);

  const orderRequired = [
    "Order Tracking",
    "Payment Issue",
    "Refund",
    "Return/Replacement",
  ].includes(intent);

  const order = orderRequired
    ? await getOrder(env.DB, orderNumber)
    : null;

  const orderFound =
    !orderRequired
      ? null
      : orderNumber
        ? Boolean(order)
        : null;

  const orderStatus = String(order?.order_status ?? "")
    .trim()
    .toLowerCase();

  const deliveryOverdue = Boolean(
    order &&
      orderStatus !== "delivered" &&
      orderStatus !== "cancelled" &&
      isPastDate(order.expected_delivery)
  );

  const urgency: "Low" | "Medium" | "High" = deliveryOverdue
    ? "High"
    : urgencyFor(message, intent);

  const refundStatus = String(order?.refund_status ?? "")
    .trim()
    .toLowerCase();

  const pendingReturnNeedsReview =
    ["Return/Replacement", "Refund"].includes(intent) &&
    orderStatus === "return requested" &&
    refundStatus === "refund pending";

  const humanReviewRequired =
    ["Payment Issue", "Human Support"].includes(intent) ||
    deliveryOverdue ||
    pendingReturnNeedsReview ||
    (intent === "Refund" &&
      /not arrived|overdue|late|two weeks|dispute/i.test(message));

  const responseText = await groqDraft(env, {
    message,
    intent,
    urgency,
    orderNumber: orderRequired ? orderNumber : null,
    order,
    orderFound,
    deliveryOverdue,
    history,
  });

  const updatedHistory: ChatMessage[] = [
    ...history,
    { role: "user" as const, content: message },
    { role: "assistant" as const, content: responseText },
  ].slice(-12);

  await env.DB.prepare(
    `INSERT INTO conversations
      (id, customer_key, messages_json, last_order_number, updated_at)
     VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(id) DO UPDATE SET
       messages_json = excluded.messages_json,
       last_order_number = excluded.last_order_number,
       updated_at = CURRENT_TIMESTAMP`
  )
    .bind(
      conversationId,
      customerKey,
      JSON.stringify(updatedHistory),
      orderRequired ? orderNumber : existing?.last_order_number ?? null
    )
    .run();

  const ticketId = crypto.randomUUID();

  await env.DB.prepare(
    `INSERT INTO tickets
      (
        id,
        customer_message,
        intent,
        urgency,
        human_review_required,
        order_number,
        order_found,
        response,
        status
      )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      ticketId,
      message,
      intent,
      urgency,
      humanReviewRequired ? 1 : 0,
      orderRequired ? orderNumber : null,
      orderRequired && orderNumber ? (order ? 1 : 0) : null,
      responseText,
      humanReviewRequired ? "Review Pending" : "AI Handled"
    )
    .run();

  const result: Analysis = {
    intent,
    urgency,
    humanReviewRequired,
    confidence: 0.9,
    orderNumber: orderRequired ? orderNumber : null,
    orderFound,
    response: responseText,
    reason: deliveryOverdue
      ? "The recorded delivery date has passed. This order requires human review."
      : pendingReturnNeedsReview
        ? "The return is requested and the refund is pending. Human review is required."
        : humanReviewRequired
          ? "This request requires human review."
          : "Response drafted using the available support context.",
    order,
  };

  return json({
    ...result,
    deliveryOverdue,
    conversationId,
    ticketId,
    status: humanReviewRequired ? "Review Pending" : "AI Handled",
  });
}

async function handleHistory(
  request: Request,
  env: ResolveIQEnv
): Promise<Response> {
  const url = new URL(request.url);
  const conversationId = url.searchParams.get("conversationId");

  if (!conversationId) {
    return json(
      { error: "conversationId is required." },
      400
    );
  }

  const row = await env.DB.prepare(
    `SELECT messages_json
     FROM conversations
     WHERE id = ?`
  )
    .bind(conversationId)
    .first<{ messages_json: string }>();

  let messages: ChatMessage[] = [];

  try {
    messages = row?.messages_json
      ? (JSON.parse(row.messages_json) as ChatMessage[])
      : [];
  } catch {
    messages = [];
  }

  return json({ messages });
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;

  let difference = 0;

  for (let i = 0; i < a.length; i++) {
    difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }

  return difference === 0;
}

async function verifyMetaSignature(
  rawBody: ArrayBuffer,
  signatureHeader: string | null,
  appSecret: string
): Promise<boolean> {
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) {
    return false;
  }

  const receivedSignature = signatureHeader
    .slice("sha256=".length)
    .toLowerCase();

  if (!/^[a-f0-9]{64}$/.test(receivedSignature)) {
    return false;
  }

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(appSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signatureBuffer = await crypto.subtle.sign(
    "HMAC",
    key,
    rawBody
  );

  const expectedSignature = Array.from(
    new Uint8Array(signatureBuffer)
  )
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

  return constantTimeEqual(receivedSignature, expectedSignature);
}

async function sendWhatsAppText(
  env: ResolveIQEnv,
  recipient: string,
  message: string
): Promise<void> {
  const accessToken = env.WHATSAPP_ACCESS_TOKEN;
  const phoneNumberId = env.WHATSAPP_PHONE_NUMBER_ID;

  if (!accessToken || !phoneNumberId) {
    throw new Error(
      "WhatsApp credentials are missing from Worker secrets."
    );
  }

  const endpoint =
    `https://graph.facebook.com/${WHATSAPP_GRAPH_API_VERSION}/` +
    `${encodeURIComponent(phoneNumberId)}/messages`;

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: recipient,
      type: "text",
      text: {
        preview_url: false,
        body: message.slice(0, 4000),
      },
    }),
  });

  if (!response.ok) {
    const details = await response.text();

    console.error(
      "WhatsApp send API error:",
      response.status,
      details
    );

    throw new Error(
      `WhatsApp message send failed (${response.status}).`
    );
  }
}

async function claimWhatsAppEvent(
  env: ResolveIQEnv,
  messageId: string
): Promise<boolean> {
  // Create the idempotency table automatically on first webhook use.
  // No manual D1 migration is required.
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS whatsapp_webhook_events (
      message_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      response_text TEXT,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`
  ).run();

  const result = await env.DB.prepare(
    `INSERT INTO whatsapp_webhook_events
      (message_id, status, updated_at)
     VALUES (?, 'processing', CURRENT_TIMESTAMP)
     ON CONFLICT(message_id) DO UPDATE SET
       status = 'processing',
       updated_at = CURRENT_TIMESTAMP
     WHERE whatsapp_webhook_events.status = 'failed'`
  )
    .bind(messageId)
    .run();

  return Number(result.meta?.changes ?? 0) > 0;
}

async function getStoredWhatsAppResponse(
  env: ResolveIQEnv,
  messageId: string
): Promise<string | null> {
  const row = await env.DB.prepare(
    `SELECT response_text
     FROM whatsapp_webhook_events
     WHERE message_id = ?`
  )
    .bind(messageId)
    .first<{ response_text: string | null }>();

  return row?.response_text?.trim() || null;
}

async function saveWhatsAppResponse(
  env: ResolveIQEnv,
  messageId: string,
  responseText: string
): Promise<void> {
  await env.DB.prepare(
    `UPDATE whatsapp_webhook_events
     SET response_text = ?, updated_at = CURRENT_TIMESTAMP
     WHERE message_id = ?`
  )
    .bind(responseText, messageId)
    .run();
}

async function setWhatsAppEventStatus(
  env: ResolveIQEnv,
  messageId: string,
  status: "sent" | "failed"
): Promise<void> {
  await env.DB.prepare(
    `UPDATE whatsapp_webhook_events
     SET status = ?, updated_at = CURRENT_TIMESTAMP
     WHERE message_id = ?`
  )
    .bind(status, messageId)
    .run();
}

async function handleWhatsAppWebhook(
  request: Request,
  env: ResolveIQEnv
): Promise<Response> {
  // Meta sends GET requests to verify the callback URL.
  if (request.method === "GET") {
    const url = new URL(request.url);

    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge");

    if (
      mode === "subscribe" &&
      token &&
      env.WHATSAPP_VERIFY_TOKEN &&
      constantTimeEqual(token, env.WHATSAPP_VERIFY_TOKEN) &&
      challenge
    ) {
      return textResponse(challenge, 200);
    }

    return textResponse("Webhook verification failed", 403);
  }

  if (request.method !== "POST") {
    return textResponse("Method not allowed", 405);
  }

  // Every POST notification must be authenticated using the Meta App Secret.
  if (!env.WHATSAPP_APP_SECRET) {
    console.error("WHATSAPP_APP_SECRET is not configured.");

    return json(
      { error: "Webhook signature verification is not configured." },
      500
    );
  }

  const rawBody = await request.arrayBuffer();

  const validSignature = await verifyMetaSignature(
    rawBody,
    request.headers.get("x-hub-signature-256"),
    env.WHATSAPP_APP_SECRET
  );

  if (!validSignature) {
    return json(
      { error: "Invalid webhook signature." },
      401
    );
  }

  let payload: WhatsAppWebhookPayload;

  try {
    payload = JSON.parse(
      new TextDecoder().decode(rawBody)
    ) as WhatsAppWebhookPayload;
  } catch {
    return json(
      { error: "Invalid webhook JSON." },
      400
    );
  }

  if (payload.object !== "whatsapp_business_account") {
    return json({
      success: true,
      ignored: true,
    });
  }

  let received = 0;
  let sent = 0;
  let failed = 0;

  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field !== "messages") continue;

      for (const incoming of change.value?.messages ?? []) {
        const messageId = String(incoming.id ?? "").trim();
        const sender = String(incoming.from ?? "").trim();

        const messageText = String(
          incoming.text?.body ??
          incoming.button?.text ??
          incoming.interactive?.button_reply?.title ??
          incoming.interactive?.list_reply?.title ??
          ""
        ).trim();

        // This initial integration processes text and interactive text replies.
        if (!messageId || !sender || !messageText) continue;

        received++;

        let claimed = false;

        try {
          claimed = await claimWhatsAppEvent(env, messageId);

          // Already processing or already sent. This prevents duplicate replies
          // when Meta retries a previously delivered webhook.
          if (!claimed) continue;

          // Reuse a saved reply when a previous attempt analyzed the message
          // successfully but failed to send the WhatsApp response.
          let replyText = await getStoredWhatsAppResponse(
            env,
            messageId
          );

          if (!replyText) {
            const conversationId = `whatsapp_${sender}`;

            const analyzeRequest = new Request(
              "https://resolveiq.internal/api/analyze",
              {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                },
                body: JSON.stringify({
                  message: messageText,
                  conversationId,
                  customerKey: `whatsapp:${sender}`,
                }),
              }
            );

            const analyzeResponse = await handleAnalyze(
              analyzeRequest,
              env
            );

            const analysis = (await analyzeResponse.json()) as {
              response?: string;
              error?: string;
            };

            if (!analyzeResponse.ok || !analysis.response) {
              throw new Error(
                analysis.error ||
                "ResolveIQ could not analyze the WhatsApp message."
              );
            }

            replyText = analysis.response;

            await saveWhatsAppResponse(
              env,
              messageId,
              replyText
            );
          }

          // Send the verified or AI-generated response to the sender.
          await sendWhatsAppText(
            env,
            sender,
            replyText
          );

          await setWhatsAppEventStatus(
            env,
            messageId,
            "sent"
          );

          sent++;
        } catch (error) {
          failed++;

          console.error(
            "WhatsApp webhook message processing failed:",
            error
          );

          if (claimed) {
            try {
              await setWhatsAppEventStatus(
                env,
                messageId,
                "failed"
              );
            } catch (statusError) {
              console.error(
                "Could not update WhatsApp event status:",
                statusError
              );
            }
          }
        }
      }
    }
  }

  if (failed > 0) {
    // A failed webhook receives a non-200 response so Meta can retry.
    return json(
      { success: false, received, sent, failed },
      500
    );
  }

  return json({
    success: true,
    received,
    sent,
  });
}

async function handleHealth(): Promise<Response> {
  return json({
    ok: true,
    service: "ResolveIQ",
    version: "1.1.0",
    status: "running",
    whatsappWebhook: WHATSAPP_WEBHOOK_PATH,
  });
}

export default {
  async fetch(
    request: Request,
    env: ResolveIQEnv
  ): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET,POST,OPTIONS",
          "access-control-allow-headers": "content-type",
        },
      });
    }

    // WhatsApp webhook callback.
    if (pathname === WHATSAPP_WEBHOOK_PATH) {
      return handleWhatsAppWebhook(request, env);
    }

    if (
      pathname === "/api/health" &&
      request.method === "GET"
    ) {
      return handleHealth();
    }

    if (
      pathname === "/api/analyze" &&
      request.method === "POST"
    ) {
      try {
        return await handleAnalyze(request, env);
      } catch (error) {
        console.error("ResolveIQ analysis error:", error);

        return json(
          {
            error:
              error instanceof Error
                ? error.message
                : "Unable to analyze the message right now.",
          },
          500
        );
      }
    }

    if (
      pathname === "/api/history" &&
      request.method === "GET"
    ) {
      try {
        return await handleHistory(request, env);
      } catch (error) {
        console.error("ResolveIQ history error:", error);

        return json(
          { error: "Unable to retrieve conversation history." },
          500
        );
      }
    }

    return env.ASSETS.fetch(request);
  },
};
