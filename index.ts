import type { Env, Order, Analysis } from "./types";

type WorkerEnv = Env & {
  WHATSAPP_ACCESS_TOKEN: string;
  WHATSAPP_PHONE_NUMBER_ID: string;
  WHATSAPP_BUSINESS_ACCOUNT_ID: string;
  WHATSAPP_VERIFY_TOKEN: string;
  WHATSAPP_APP_SECRET: string;
};

type ChatMessage = {
  role: "user" | "assistant";
  content: string;
  externalMessageId?: string;
};

type WhatsAppMessage = {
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

type WhatsAppPayload = {
  object?: string;
  entry?: Array<{
    id?: string;
    changes?: Array<{
      field?: string;
      value?: {
        metadata?: {
          phone_number_id?: string;
        };
        messages?: WhatsAppMessage[];
      };
    }>;
  }>;
};

type WhatsAppAnalysisResult = {
  response?: string;
  duplicate?: boolean;
};

const GRAPH_API_VERSION = "v27.0";
const WHATSAPP_WEBHOOK_PATH = "/api/whatsapp/webhook";

const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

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

  if (
    /charged twice|duplicate charge|double charge|charged two times/.test(m)
  ) {
    return "Payment Issue";
  }

  if (/return|replacement|wrong product|wrong item/.test(m)) {
    return "Return/Replacement";
  }

  if (/refund|money back/.test(m)) {
    return "Refund";
  }

  if (/where is my order|track|tracking|order status|delivery/.test(m)) {
    return "Order Tracking";
  }

  if (/human|agent|representative|real person/.test(m)) {
    return "Human Support";
  }

  if (/price|feature|product information/.test(m)) {
    return "Product Information";
  }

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

  if (intent === "Refund" || intent === "Return/Replacement") {
    return "Medium";
  }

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

/* -------------------------------------------------------
   AI RESPONSE GENERATION AND SAFEGUARDS
------------------------------------------------------- */

async function groqDraft(
  env: Env,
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
  const orderLabel = input.orderNumber ?? "your order";
  const order = input.order;

  const verifiedOrderStatus = String(order?.order_status ?? "")
    .trim()
    .toLowerCase();

  const verifiedRefundStatus = String(order?.refund_status ?? "")
    .trim()
    .toLowerCase();

  const verifiedPaymentStatus = String(order?.payment_status ?? "")
    .trim()
    .toLowerCase();

  const pendingReturnRefund =
    Boolean(order) &&
    verifiedOrderStatus === "return requested" &&
    verifiedRefundStatus === "refund pending";

  // ORD-1003: deterministic return/refund response.
  if (
    pendingReturnRefund &&
    ["Return/Replacement", "Refund"].includes(input.intent)
  ) {
    return `Your return request for order ${orderLabel} has been recorded, and the current refund status is Pending. The return procedure has not been verified in the available order record, so please confirm the instructions with support before sending the item back.`;
  }

  // ORD-1004: deterministic duplicate-payment response.
  if (input.intent === "Payment Issue" && order) {
    const recordedRefund = order.refund_status
      ? ` The recorded refund status is ${order.refund_status}.`
      : "";

    if (verifiedPaymentStatus.includes("duplicate charge")) {
      return `Our records show a duplicate charge for order ${orderLabel}.${recordedRefund} This payment issue requires human review. The available order record does not confirm that an investigation has started or that a refund has been approved.`;
    }

    return `Your payment concern for order ${orderLabel} requires human review.${recordedRefund} The available order record does not confirm that an investigation has started or that a refund has been approved.`;
  }

  // Verified-data fallback if Groq is unavailable.
  const safeFallback = (): string => {
    if (input.deliveryOverdue && order) {
      return `Your order ${orderLabel} was shipped, but its expected delivery date of ${order.expected_delivery} has passed. We understand your concern. This shipment requires support review so its current status can be verified.`;
    }

    if (pendingReturnRefund) {
      return `Your return request for order ${orderLabel} has been recorded, and the current refund status is Pending. Please confirm the return instructions with support before sending the item back.`;
    }

    if (input.intent === "Payment Issue" && order) {
      const recordedRefund = order.refund_status
        ? ` The recorded refund status is ${order.refund_status}.`
        : "";

      return `Your payment concern for order ${orderLabel} requires human review.${recordedRefund} The available order record does not confirm that an investigation has started or that a refund has been approved.`;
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
  };

  if (!env.GROQ_API_KEY) {
    return safeFallback();
  }

  const system = `
You are ResolveIQ, an AI-powered e-commerce customer support assistant.

Your job is to draft concise, helpful and natural customer support responses.

STRICT INFORMATION RULES:

1. Use only verified information supplied in the order record.
2. Never invent order numbers, payment details, refund status, tracking numbers, delivery dates or customer details.
3. If orderFound is false, explain that the order could not be found and ask the customer to verify the order number.
4. If an order number is required but missing, ask the customer to provide it.
5. If orderFound is true, use the verified order information to answer the customer.
6. Never claim that a refund has been processed unless the supplied record confirms it.
7. Never claim that an agent has been contacted or an investigation has started.
8. Payment disputes and duplicate charges require human review.
9. Do not invent company policies, delivery guarantees or refund timelines.
10. Keep responses natural, polite and concise.
11. Use 1-4 short sentences.
12. Never promise a future update or refund processing.
13. Never invent return procedures or shipping labels.
14. If a human agent is requested, acknowledge it without claiming a transfer.

OVERDUE DELIVERY RULES:

15. If deliveryOverdue is true, explain that the recorded delivery date has passed.
16. Do not invent a replacement delivery date.
17. Explain that the case requires support review.
18. Never claim that a support investigation has started.

The response is a draft for a support agent to review.

Current verified context:
- Customer message: ${input.message}
- Detected intent: ${input.intent}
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

  let response: Response;

  try {
    response = await fetch(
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
  } catch (error) {
    console.error("Groq network error:", error);
    return safeFallback();
  }

  if (!response.ok) {
    const errorDetails = await response.text();
    console.error("Groq API error:", response.status, errorDetails);
    return safeFallback();
  }

  let data: {
    choices?: Array<{
      message?: {
        content?: string;
      };
    }>;
  };

  try {
    data = (await response.json()) as typeof data;
  } catch (error) {
    console.error("Groq returned invalid JSON:", error);
    return safeFallback();
  }

  const result = data.choices?.[0]?.message?.content;

  if (typeof result !== "string" || !result.trim()) {
    console.error("Groq returned an empty response.");
    return safeFallback();
  }

  const draft = result.trim();

  const incompleteEnding =
    /\b(and|or|but|as|with|to|for|of|the|a|an|we|our|have|has|will|when|once)\s*[,;:]?\s*$/i.test(
      draft
    );

  const unsupportedPromise =
    /\b(we(?:'ll| will) update you|we will keep you updated|as soon as we have|refund will be issued|will have our team review|our team will investigate|investigation has started)\b/i.test(
      draft
    );

  if (!incompleteEnding && !unsupportedPromise) {
    return draft;
  }

  return safeFallback();
}

/* -------------------------------------------------------
   ANALYZE CUSTOMER MESSAGE AND CREATE SUPPORT TICKET
------------------------------------------------------- */

async function handleAnalyze(
  request: Request,
  env: Env
): Promise<Response> {
  let body: {
    message?: string;
    conversationId?: string;
    customerKey?: string;
    externalMessageId?: string;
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

  const externalMessageId =
    String(body.externalMessageId ?? "").trim() || null;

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

  // Protect against Meta webhook retries processing the same message twice.
  if (
    externalMessageId &&
    history.some(
      (entry) => entry.externalMessageId === externalMessageId
    )
  ) {
    return json({ ok: true, duplicate: true });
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

  const orderStatus = String(order?.order_status ?? "").toLowerCase();

  const deliveryOverdue = Boolean(
    order &&
      orderStatus !== "delivered" &&
      orderStatus !== "cancelled" &&
      isPastDate(order.expected_delivery)
  );

  const baseUrgency = urgencyFor(message, intent);

  const urgency: "Low" | "Medium" | "High" = deliveryOverdue
    ? "High"
    : baseUrgency;

  const refundStatus = String(order?.refund_status ?? "")
    .trim()
    .toLowerCase();

  const currentOrderStatus = String(order?.order_status ?? "")
    .trim()
    .toLowerCase();

  const pendingReturnNeedsReview =
    ["Return/Replacement", "Refund"].includes(intent) &&
    currentOrderStatus === "return requested" &&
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
    {
      role: "user",
      content: message,
      ...(externalMessageId ? { externalMessageId } : {}),
    },
    {
      role: "assistant",
      content: responseText,
    },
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

/* -------------------------------------------------------
   WHATSAPP MESSAGE EXTRACTION
------------------------------------------------------- */

function extractWhatsAppText(
  message: WhatsAppMessage
): string | null {
  if (message.type === "text") {
    return message.text?.body?.trim() || null;
  }

  if (message.type === "button") {
    return message.button?.text?.trim() || null;
  }

  if (message.type === "interactive") {
    return (
      message.interactive?.button_reply?.title?.trim() ||
      message.interactive?.list_reply?.title?.trim() ||
      null
    );
  }

  return null;
}

/* -------------------------------------------------------
   WHATSAPP SIGNATURE VALIDATION
------------------------------------------------------- */

function hexToBytes(hex: string): Uint8Array | null {
  if (
    !hex ||
    hex.length % 2 !== 0 ||
    !/^[0-9a-f]+$/i.test(hex)
  ) {
    return null;
  }

  const bytes = new Uint8Array(hex.length / 2);

  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  }

  return bytes;
}

async function verifyWhatsAppSignature(
  rawBody: ArrayBuffer,
  signatureHeader: string | null,
  appSecret: string
): Promise<boolean> {
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) {
    return false;
  }

  const signatureHex = signatureHeader.slice(7);
  const signatureBytes = hexToBytes(signatureHex);

  if (!signatureBytes) {
    return false;
  }

  try {
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(appSecret),
      {
        name: "HMAC",
        hash: "SHA-256",
      },
      false,
      ["verify"]
    );

    return await crypto.subtle.verify(
      "HMAC",
      key,
      signatureBytes,
      rawBody
    );
  } catch (error) {
    console.error("WhatsApp signature verification error:", error);
    return false;
  }
}

/* -------------------------------------------------------
   SEND WHATSAPP TEXT MESSAGE
------------------------------------------------------- */

async function sendWhatsAppText(
  env: WorkerEnv,
  recipient: string,
  message: string
): Promise<void> {
  const endpoint =
    `https://graph.facebook.com/${GRAPH_API_VERSION}/` +
    `${encodeURIComponent(env.WHATSAPP_PHONE_NUMBER_ID)}/messages`;

  const payload = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: recipient,
    type: "text",
    text: {
      preview_url: false,
      body: message.slice(0, 4096),
    },
  };

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errorDetails = await response.text();

    console.error(
      "WhatsApp send message failed:",
      response.status,
      errorDetails
    );

    throw new Error(
      `WhatsApp message send failed with status ${response.status}.`
    );
  }
}

/* -------------------------------------------------------
   PROCESS INCOMING WHATSAPP EVENTS
------------------------------------------------------- */

async function processWhatsAppPayload(
  payload: WhatsAppPayload,
  env: WorkerEnv
): Promise<void> {
  if (payload.object !== "whatsapp_business_account") {
    return;
  }

  for (const entry of payload.entry ?? []) {
    // Process only events for the configured WhatsApp Business Account.
    if (
      entry.id &&
      env.WHATSAPP_BUSINESS_ACCOUNT_ID &&
      entry.id !== env.WHATSAPP_BUSINESS_ACCOUNT_ID
    ) {
      continue;
    }

    for (const change of entry.changes ?? []) {
      if (change.field !== "messages") {
        continue;
      }

      const value = change.value;

      if (!value) {
        continue;
      }

      const incomingPhoneNumberId =
        value.metadata?.phone_number_id;

      // Ignore messages received on an unexpected phone-number asset.
      if (
        incomingPhoneNumberId &&
        incomingPhoneNumberId !== env.WHATSAPP_PHONE_NUMBER_ID
      ) {
        continue;
      }

      for (const incomingMessage of value.messages ?? []) {
        const sender = String(incomingMessage.from ?? "").trim();
        const externalMessageId =
          String(incomingMessage.id ?? "").trim();

        if (!sender || !externalMessageId) {
          continue;
        }

        try {
          const customerMessage =
            extractWhatsAppText(incomingMessage);

          // The current prototype handles text, button and list replies.
          if (!customerMessage) {
            await sendWhatsAppText(
              env,
              sender,
              "Thank you for contacting ResolveIQ. Please send your question as a text message so I can check your order and assist you."
            );

            continue;
          }

          // Keep a stable conversation for each WhatsApp sender.
          const conversationId = `whatsapp-${sender}`;

          const analyzeRequest = new Request(
            "https://resolveiq.internal/api/analyze",
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
              },
              body: JSON.stringify({
                message: customerMessage,
                conversationId,
                customerKey: sender,
                externalMessageId,
              }),
            }
          );

          const analysisResponse = await handleAnalyze(
            analyzeRequest,
            env
          );

          if (!analysisResponse.ok) {
            throw new Error(
              `ResolveIQ analysis returned HTTP ${analysisResponse.status}.`
            );
          }

          const analysis =
            (await analysisResponse.json()) as WhatsAppAnalysisResult;

          // A repeated Meta webhook event must not send another reply.
          if (analysis.duplicate) {
            continue;
          }

          if (
            typeof analysis.response !== "string" ||
            !analysis.response.trim()
          ) {
            throw new Error("ResolveIQ generated an empty response.");
          }

          // Send the generated response to the same WhatsApp sender.
          await sendWhatsAppText(
            env,
            sender,
            analysis.response
          );

          console.log(
            "ResolveIQ WhatsApp message processed:",
            externalMessageId
          );
        } catch (error) {
          // Keep webhook processing alive for other messages.
          console.error(
            "WhatsApp incoming message processing failed:",
            error
          );
        }
      }
    }
  }
}

/* -------------------------------------------------------
   WHATSAPP WEBHOOK GET VERIFICATION AND POST HANDLER
------------------------------------------------------- */

async function handleWhatsAppWebhook(
  request: Request,
  env: WorkerEnv,
  ctx: ExecutionContext
): Promise<Response> {
  if (request.method === "GET") {
    const url = new URL(request.url);

    const mode = url.searchParams.get("hub.mode");
    const verifyToken = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge");

    if (!env.WHATSAPP_VERIFY_TOKEN) {
      return new Response("Webhook verification token is not configured.", {
        status: 500,
      });
    }

    if (
      mode === "subscribe" &&
      verifyToken === env.WHATSAPP_VERIFY_TOKEN &&
      challenge
    ) {
      return new Response(challenge, {
        status: 200,
        headers: {
          "content-type": "text/plain; charset=utf-8",
        },
      });
    }

    return new Response("Webhook verification failed.", {
      status: 403,
    });
  }

  if (request.method === "POST") {
    if (
      !env.WHATSAPP_APP_SECRET ||
      !env.WHATSAPP_ACCESS_TOKEN ||
      !env.WHATSAPP_PHONE_NUMBER_ID ||
      !env.WHATSAPP_BUSINESS_ACCOUNT_ID
    ) {
      return json(
        { error: "WhatsApp configuration is incomplete." },
        500
      );
    }

    // Read the original bytes before parsing JSON.
    const rawBody = await request.arrayBuffer();

    const signature = request.headers.get("X-Hub-Signature-256");

    const signatureValid = await verifyWhatsAppSignature(
      rawBody,
      signature,
      env.WHATSAPP_APP_SECRET
    );

    if (!signatureValid) {
      return json({ error: "Invalid WhatsApp webhook signature." }, 401);
    }

    let payload: WhatsAppPayload;

    try {
      payload = JSON.parse(
        new TextDecoder().decode(rawBody)
      ) as WhatsAppPayload;
    } catch {
      return json({ error: "Invalid WhatsApp webhook JSON." }, 400);
    }

    // Acknowledge Meta immediately and process the event in the Worker lifetime.
    ctx.waitUntil(
      processWhatsAppPayload(payload, env).catch((error) => {
        console.error("WhatsApp webhook processing error:", error);
      })
    );

    return json({ received: true });
  }

  return new Response("Method not allowed.", {
    status: 405,
    headers: {
      allow: "GET, POST",
    },
  });
}

/* -------------------------------------------------------
   EXISTING CONVERSATION HISTORY ENDPOINT
------------------------------------------------------- */

async function handleHistory(
  request: Request,
  env: Env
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

async function handleHealth(): Promise<Response> {
  return json({
    ok: true,
    service: "ResolveIQ",
    version: "1.1.0",
    status: "running",
    whatsappWebhook: "configured",
  });
}

/* -------------------------------------------------------
   MAIN CLOUDFLARE WORKER
------------------------------------------------------- */

export default {
  async fetch(
    request: Request,
    env: WorkerEnv,
    ctx: ExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url);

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

    // WhatsApp Cloud API webhook.
    if (url.pathname === WHATSAPP_WEBHOOK_PATH) {
      return handleWhatsAppWebhook(request, env, ctx);
    }

    if (
      url.pathname === "/api/health" &&
      request.method === "GET"
    ) {
      return handleHealth();
    }

    if (
      url.pathname === "/api/analyze" &&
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
      url.pathname === "/api/history" &&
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
