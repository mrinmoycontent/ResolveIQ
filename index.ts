import type { Env, Order, Analysis } from "./types";

type WhatsAppBindings = {
  WHATSAPP_ACCESS_TOKEN?: string;
  WHATSAPP_PHONE_NUMBER_ID?: string;
  WHATSAPP_BUSINESS_ACCOUNT_ID?: string;
  WHATSAPP_VERIFY_TOKEN?: string;
  WHATSAPP_APP_SECRET?: string;
  WHATSAPP_GRAPH_API_VERSION?: string;
};

type ChatMessage = {
  role: "user" | "assistant";
  content: string;
  providerMessageId?: string;
};

type WhatsAppMessage = {
  id?: string;
  from?: string;
  type?: string;
  text?: { body?: string };
  interactive?: {
    button_reply?: { title?: string };
    list_reply?: { title?: string };
  };
  button?: { text?: string };
};

type WhatsAppWebhookPayload = {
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
  const normalized = message
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, "-");

  const match = normalized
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

/* =========================================================
   VERIFIED RESPONSE GENERATION
========================================================= */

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

  const orderStatus = String(order?.order_status ?? "")
    .trim()
    .toLowerCase();

  const refundStatus = String(order?.refund_status ?? "")
    .trim()
    .toLowerCase();

  const paymentStatus = String(order?.payment_status ?? "")
    .trim()
    .toLowerCase();

  const pendingReturnRefund =
    Boolean(order) &&
    orderStatus === "return requested" &&
    refundStatus === "refund pending";

  if (
    pendingReturnRefund &&
    ["Return/Replacement", "Refund"].includes(input.intent)
  ) {
    return `Your return request for order ${orderLabel} has been recorded, and the current refund status is Pending. The return procedure has not been verified in the available order record, so please confirm the instructions with support before sending the item back.`;
  }

  if (input.intent === "Payment Issue" && order) {
    const recordedRefund = order.refund_status
      ? ` The recorded refund status is ${order.refund_status}.`
      : "";

    if (paymentStatus.includes("duplicate charge")) {
      return `Our records show a duplicate charge for order ${orderLabel}.${recordedRefund} This payment issue requires human review. The available order record does not confirm that an investigation has started or that a refund has been approved.`;
    }

    return `Your payment concern for order ${orderLabel} requires human review.${recordedRefund} The available order record does not confirm that an investigation has started or that a refund has been approved.`;
  }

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

Draft concise, polite and natural customer support responses.

STRICT RULES:

1. Use only verified information from the supplied order record.
2. Never invent order numbers, payment details, refunds, tracking numbers or delivery dates.
3. If an order cannot be found, ask the customer to verify its number.
4. Never claim a refund has been processed unless confirmed by the record.
5. Never claim an agent has been contacted or an investigation has started.
6. Never invent company policies or refund timelines.
7. Never invent return instructions, labels, addresses or pickup arrangements.
8. Never promise that a pending refund will be processed or approved.
9. Never promise a future update.
10. If return instructions are unavailable, ask the customer to confirm them with support before sending the item.
11. If delivery is overdue, explain that the recorded delivery date has passed.
12. Do not invent another delivery date.
13. Use 1-4 short sentences.
14. No email greetings or sign-offs.
15. The response is a draft for support review.

Verified context:
Customer message: ${input.message}
Intent: ${input.intent}
Urgency: ${input.urgency}
Order number: ${input.orderNumber ?? "Not provided"}
Order found: ${input.orderFound}
Delivery overdue: ${input.deliveryOverdue}
Order record: ${JSON.stringify(order)}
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
        content: input.message,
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
      console.error("Groq API error:", response.status);
      return safeFallback();
    }

    const data = (await response.json()) as {
      choices?: Array<{
        message?: { content?: string };
      }>;
    };

    const result = data.choices?.[0]?.message?.content;

    if (typeof result !== "string" || !result.trim()) {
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

    if (incompleteEnding || unsupportedPromise) {
      return safeFallback();
    }

    return draft;
  } catch (error) {
    console.error("Groq request failed:", error);
    return safeFallback();
  }
}

/* =========================================================
   EXISTING RESOLVEIQ ANALYSIS AND TICKET WORKFLOW
========================================================= */

async function handleAnalyze(
  request: Request,
  env: Env
): Promise<Response> {
  let body: {
    message?: string;
    conversationId?: string;
    customerKey?: string;
    providerMessageId?: string;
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

  // Prevent processing the same WhatsApp webhook message repeatedly.
  if (body.providerMessageId) {
    const duplicateIndex = history.findIndex(
      (item) => item.providerMessageId === body.providerMessageId
    );

    if (duplicateIndex >= 0) {
      const previousResponse = history
        .slice(duplicateIndex + 1)
        .find((item) => item.role === "assistant")?.content ?? "";

      return json({
        duplicateMessage: true,
        response: previousResponse,
        conversationId,
      });
    }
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
      ...(body.providerMessageId
        ? { providerMessageId: body.providerMessageId }
        : {}),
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

/* =========================================================
   WHATSAPP SIGNATURE VERIFICATION
========================================================= */

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;

  let difference = 0;

  for (let i = 0; i < a.length; i++) {
    difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }

  return difference === 0;
}

async function verifyWhatsAppSignature(
  rawBody: string,
  signatureHeader: string | null,
  appSecret: string
): Promise<boolean> {
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) {
    return false;
  }

  const suppliedSignature = signatureHeader.slice(7).toLowerCase();

  if (!/^[a-f0-9]{64}$/.test(suppliedSignature)) {
    return false;
  }

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(appSecret),
    {
      name: "HMAC",
      hash: "SHA-256",
    },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(rawBody)
  );

  const expectedSignature = Array.from(new Uint8Array(signature))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

  return constantTimeEqual(
    suppliedSignature,
    expectedSignature
  );
}

/* =========================================================
   WHATSAPP OUTGOING MESSAGE
========================================================= */

async function sendWhatsAppText(
  env: WhatsAppBindings,
  recipient: string,
  messageText: string
): Promise<void> {
  if (!env.WHATSAPP_ACCESS_TOKEN) {
    throw new Error("WHATSAPP_ACCESS_TOKEN is missing.");
  }

  if (!env.WHATSAPP_PHONE_NUMBER_ID) {
    throw new Error("WHATSAPP_PHONE_NUMBER_ID is missing.");
  }

  const apiVersion = env.WHATSAPP_GRAPH_API_VERSION || "v27.0";

  const endpoint =
    `https://graph.facebook.com/${apiVersion}/` +
    `${env.WHATSAPP_PHONE_NUMBER_ID}/messages`;

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: recipient,
      type: "text",
      text: {
        preview_url: false,
        body: messageText,
      },
    }),
  });

  if (!response.ok) {
    const errorDetails = await response.text();

    console.error(
      "WhatsApp send error:",
      response.status,
      errorDetails
    );

    throw new Error(
      `WhatsApp API send failed with status ${response.status}.`
    );
  }
}

/* =========================================================
   WHATSAPP WEBHOOK VERIFICATION - GET
========================================================= */

async function handleWhatsAppVerification(
  request: Request,
  env: WhatsAppBindings
): Promise<Response> {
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
        "content-type": "text/plain",
      },
    });
  }

  return new Response("Webhook verification failed.", {
    status: 403,
  });
}

/* =========================================================
   WHATSAPP MESSAGE EXTRACTION
========================================================= */

function extractWhatsAppText(
  message: WhatsAppMessage
): string | null {
  if (message.type === "text" && message.text?.body) {
    return message.text.body.trim();
  }

  if (message.interactive?.button_reply?.title) {
    return message.interactive.button_reply.title.trim();
  }

  if (message.interactive?.list_reply?.title) {
    return message.interactive.list_reply.title.trim();
  }

  if (message.button?.text) {
    return message.button.text.trim();
  }

  return null;
}

/* =========================================================
   WHATSAPP WEBHOOK - POST
========================================================= */

async function handleWhatsAppWebhook(
  request: Request,
  env: Env
): Promise<Response> {
  const waEnv = env as Env & WhatsAppBindings;

  if (
    !waEnv.WHATSAPP_ACCESS_TOKEN ||
    !waEnv.WHATSAPP_PHONE_NUMBER_ID ||
    !waEnv.WHATSAPP_APP_SECRET ||
    !waEnv.WHATSAPP_VERIFY_TOKEN
  ) {
    return json(
      { error: "WhatsApp configuration is incomplete." },
      500
    );
  }

  const rawBody = await request.text();

  const validSignature = await verifyWhatsAppSignature(
    rawBody,
    request.headers.get("x-hub-signature-256"),
    waEnv.WHATSAPP_APP_SECRET
  );

  if (!validSignature) {
    return json(
      { error: "Invalid WhatsApp webhook signature." },
      401
    );
  }

  let payload: WhatsAppWebhookPayload;

  try {
    payload = JSON.parse(rawBody) as WhatsAppWebhookPayload;
  } catch {
    return json({ error: "Invalid webhook JSON." }, 400);
  }

  if (payload.object !== "whatsapp_business_account") {
    return json({ received: true });
  }

  for (const entry of payload.entry ?? []) {
    if (
      waEnv.WHATSAPP_BUSINESS_ACCOUNT_ID &&
      entry.id &&
      entry.id !== waEnv.WHATSAPP_BUSINESS_ACCOUNT_ID
    ) {
      console.warn("Ignoring webhook for an unexpected WhatsApp account.");
      continue;
    }

    for (const change of entry.changes ?? []) {
      if (change.field !== "messages") continue;

      const value = change.value;

      if (!value) continue;

      const metadataPhoneId =
        value.metadata?.phone_number_id;

      if (
        metadataPhoneId &&
        metadataPhoneId !== waEnv.WHATSAPP_PHONE_NUMBER_ID
      ) {
        console.warn("Ignoring webhook for an unexpected phone number.");
        continue;
      }

      for (const incomingMessage of value.messages ?? []) {
        const sender = incomingMessage.from;
        const providerMessageId = incomingMessage.id;

        if (!sender || !providerMessageId) continue;

        const incomingText = extractWhatsAppText(incomingMessage);

        // This initial integration handles text and interactive replies.
        if (!incomingText) {
          await sendWhatsAppText(
            waEnv,
            sender,
            "Thank you for contacting ResolveIQ. This support assistant currently handles text messages. Please describe your issue in a text message so I can help."
          );

          continue;
        }

        const conversationId = `whatsapp-${sender}`;

        const analysisRequest = new Request(
          "https://resolveiq.internal/api/analyze",
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
            },
            body: JSON.stringify({
              message: incomingText,
              conversationId,
              customerKey: sender,
              providerMessageId,
            }),
          }
        );

        const analysisResponse = await handleAnalyze(
          analysisRequest,
          env
        );

        const analysis = (await analysisResponse.json()) as {
          error?: string;
          response?: string;
          duplicateMessage?: boolean;
        };

        if (!analysisResponse.ok) {
          throw new Error(
            analysis.error || "ResolveIQ analysis failed."
          );
        }

        if (
          typeof analysis.response !== "string" ||
          !analysis.response.trim()
        ) {
          throw new Error("ResolveIQ returned an empty response.");
        }

        // The same message ID returns its previously saved response
        // instead of creating another ticket.
        await sendWhatsAppText(
          waEnv,
          sender,
          analysis.response
        );
      }
    }
  }

  return json({ received: true });
}

/* =========================================================
   CONVERSATION HISTORY
========================================================= */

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

/* =========================================================
   HEALTH CHECK
========================================================= */

async function handleHealth(): Promise<Response> {
  return json({
    ok: true,
    service: "ResolveIQ",
    version: "1.1.0",
    status: "running",
    whatsappWebhook: "/webhooks/whatsapp",
  });
}

/* =========================================================
   MAIN CLOUDFLARE WORKER
========================================================= */

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const waEnv = env as Env & WhatsAppBindings;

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

    // Meta webhook verification.
    if (
      url.pathname === "/webhooks/whatsapp" &&
      request.method === "GET"
    ) {
      return handleWhatsAppVerification(request, waEnv);
    }

    // Incoming WhatsApp messages.
    if (
      url.pathname === "/webhooks/whatsapp" &&
      request.method === "POST"
    ) {
      try {
        return await handleWhatsAppWebhook(request, env);
      } catch (error) {
        console.error("WhatsApp webhook processing error:", error);

        return json(
          {
            error:
              error instanceof Error
                ? error.message
                : "Unable to process the WhatsApp webhook.",
          },
          500
        );
      }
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
