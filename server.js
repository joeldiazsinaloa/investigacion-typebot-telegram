// index.js
import express from "express";
import axios from "axios";

const app = express();
app.use(express.json({ limit: "10mb" }));

/*
  CONFIG - ajusta estas variables
*/
const EVOLUTION_BASE = process.env.EVOLUTION_BASE || "https://tu-evolution-api.example.com"; // sin slash final
const EVOLUTION_APIKEY = process.env.EVOLUTION_APIKEY || "TU_APIKEY_EVOLUTION";
const EVOLUTION_INSTANCE = process.env.EVOLUTION_INSTANCE || "instance"; // nombre de la instancia en Evolution
const TYPEBOT_WEBHOOK_URL = process.env.TYPEBOT_WEBHOOK_URL || "https://typebot.io/api/v1/webhook/TU_WEBHOOK_ID";

/* --- Estado simple en memoria --- */
const pendingInputs = new Map(); // phone -> { expecting: true, meta?: {...} }

/* --- Helpers: llamadas a Evolution API --- */
async function sendTextViaEvolution(number, text) {
  const url = `${EVOLUTION_BASE}/message/sendText/${EVOLUTION_INSTANCE}`;
  const body = { number, text };
  return axios.post(url, body, { headers: { apikey: EVOLUTION_APIKEY } });
}

async function sendMediaUrlViaEvolution(number, mediaUrl, caption) {
  const url = `${EVOLUTION_BASE}/message/sendMediaURL/${EVOLUTION_INSTANCE}`;
  const body = { number, url: mediaUrl, caption };
  return axios.post(url, body, { headers: { apikey: EVOLUTION_APIKEY } });
}

async function sendButtonsViaEvolution(number, title, description, footer, buttons) {
  // buttons: [{ id: "opt1", title: "Sí" }, ...]
  const url = `${EVOLUTION_BASE}/message/sendButtons/${EVOLUTION_INSTANCE}`;
  const body = { number, title, description, footer, buttons };
  return axios.post(url, body, { headers: { apikey: EVOLUTION_APIKEY } });
}

async function sendListViaEvolution(number, title, description, footer, sections) {
  // sections: [{ title:"Opciones", rows:[{id:"r1", title:"Uno", description:"..."}] }]
  const url = `${EVOLUTION_BASE}/message/sendList/${EVOLUTION_INSTANCE}`;
  const body = { number, title, description, footer, sections };
  return axios.post(url, body, { headers: { apikey: EVOLUTION_APIKEY } });
}

/* --- Función que traduce un "bubble" de Typebot al envío por Evolution --- */
async function dispatchBubbleToWhatsApp(number, bubble) {
  if (!bubble || !bubble.type) return;

  try {
    if (bubble.type === "text") {
      await sendTextViaEvolution(number, bubble.text || "");
    } else if (bubble.type === "image") {
      // Evolution espera url en body.url o url, dependiendo de versión; usamos url
      await sendMediaUrlViaEvolution(number, bubble.url, bubble.caption || "");
    } else if (bubble.type === "buttons") {
      // Transformar botones del formato Typebot a Evolution
      // Typebot: buttons: [{ label, value }]
      const evoButtons = (bubble.buttons || []).map((b, i) => ({
        id: b.value ?? `btn_${i}`,
        title: b.label ?? b.value ?? `Opción ${i + 1}`
      }));
      await sendButtonsViaEvolution(number, bubble.text || bubble.title || " ", bubble.description || "", bubble.footer || "", evoButtons);
    } else if (bubble.type === "list") {
      // Typebot puede enviar list como { sections: [...] } - adaptamos
      const sections = bubble.sections || [{
        title: bubble.title || "Opciones",
        rows: (bubble.items || []).map((it, i) => ({
          id: it.value ?? `r_${i}`,
          title: it.label || it.title || `Item ${i+1}`,
          description: it.description || ""
        }))
      }];
      await sendListViaEvolution(number, bubble.title || "Elige una opción", bubble.description || "", bubble.footer || "", sections);
    } else if (bubble.type === "input") {
      // Pedir input: guardamos estado y enviamos el placeholder como texto
      pendingInputs.set(number, { expecting: true, meta: bubble.meta || null });
      await sendTextViaEvolution(number, bubble.placeholder || bubble.label || "Escribe tu respuesta:");
    } else if (bubble.type === "end") {
      await sendTextViaEvolution(number, bubble.text || "Gracias. Conversación finalizada.");
      // limpia estado si existiera
      pendingInputs.delete(number);
    } else {
      // Fallback: enviar contenido textual si viene algo no esperado
      const fallback = bubble.text || JSON.stringify(bubble).slice(0, 120);
      await sendTextViaEvolution(number, fallback);
    }
  } catch (err) {
    console.error("Error dispatching bubble:", err.response?.data || err.message);
  }
}

/* --- Webhook: Evolution -> recibe mensajes de WhatsApp --- */
app.post("/webhook/evolution", async (req, res) => {
  try {
    // Evolution suele enviar eventos tipo MESSAGES_UPSERT con body.data.messages
    const body = req.body || {};
    // Normalizamos: buscar array de mensajes en distintas versiones
    const messages =
      body?.data?.messages ||
      body?.messages ||
      (Array.isArray(body?.items) ? body.items : null) ||
      [];

    // si no hay mensajes, responder OK
    if (!messages || messages.length === 0) {
      return res.status(200).send({ ok: true });
    }

    // Procesar cada mensaje
    for (const msgWrapper of messages) {
      // Intentamos localizar el objeto mensaje según payloads distintos
      const msg = msgWrapper.message ?? msgWrapper; // a veces viene en .message
      const remoteJid = msg?.key?.remoteJid || msg?.from || msg?.participant || msg?.sender || msg?.chatId;
      if (!remoteJid) continue;

      // Normalizar número: Evolution espera el número sin @s.whatsapp.net para enviar,
      // pero los endpoints aceptan el número en formato internacional (ej: 5219999999999).
      // Si remoteJid es '5219999999999@s.whatsapp.net' lo limpiamos.
      const number = String(remoteJid).replace(/@.*$/, ""); // ejemplo: 5219999999999

      // Obtener el texto enviado (varía por tipo de mensaje)
      let text = null;
      if (msg?.messageTimestamp && msg?.message) {
        // estructura extendida (Baileys-like)
        const m = msg.message;
        // varios tipos: conversation, extendedTextMessage, imageMessage.caption, buttonResponse, listResponse, etc.
        text =
          m.conversation ??
          m.extendedTextMessage?.text ??
          m.imageMessage?.caption ??
          m.documentMessage?.caption ??
          m.videoMessage?.caption ??
          m.buttonsResponseMessage?.selectedButtonId ??
          m.listResponseMessage?.singleSelectReply?.selectedRowId ??
          null;
      } else {
        // payload simplificado
        text = msg?.text ?? msg?.body ?? msg?.content ?? null;
      }

      // Si no hay texto (p.ej. media-only) podemos manejarlo según necesidad
      if (!text && msg?.message && msg.message?.imageMessage) {
        // ejemplo: usuario envió foto; podemos mandar metadata a Typebot o pedir confirmación
        text = "[imagen recibida]";
      }

      // Preparar payload para Typebot
      const isAnswer = pendingInputs.has(number);
      const payload = {
        sessionId: number,
        ...(isAnswer ? { answer: text } : { message: text })
      };

      // Si fue answer, limpiamos pendingInputs
      if (isAnswer) pendingInputs.delete(number);

      // Enviar a Typebot
      let typebotRes;
      try {
        typebotRes = await axios.post(TYPEBOT_WEBHOOK_URL, payload, { timeout: 15000 });
      } catch (err) {
        console.error("Error llamando Typebot:", err.response?.data || err.message);
        continue; // seguimos con otros mensajes
      }

      // Obtener bubbles/respuestas de Typebot
      const bubbles = typebotRes.data?.messages || typebotRes.data || [];

      // Enviar cada bubble a WhatsApp vía Evolution
      for (const bubble of bubbles) {
        // dispatch -> envía al número por Evolution
        await dispatchBubbleToWhatsApp(number, bubble);
      }
    }

    // Respondemos OK a Evolution
    res.status(200).send({ ok: true });
  } catch (err) {
    console.error("Webhook error:", err.response?.data || err.message);
    res.sendStatus(500);
  }
});

/* --- Ruta de salud --- */
app.get("/health", (req, res) => res.send({ ok: true }));

/* --- Start --- */
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Bridge escuchando en :${PORT}`));
