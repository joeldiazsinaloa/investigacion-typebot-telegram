import express from "express";
import axios from "axios";

const app = express();
app.use(express.json());

const TELEGRAM_TOKEN = "TU_TOKEN_TELEGRAM"; 
const TELEGRAM_API = `https://api.telegram.org/bot${TELEGRAM_TOKEN}`;
const TYPEBOT_WEBHOOK_URL = "https://typebot.io/api/v1/webhook/TU_WEBHOOK_ID";

// Memoria para saber si el usuario debe responder a un input
const pendingInputs = new Map();

// 🔹 Función: enviar contenido a Telegram
async function sendTelegram(chatId, content) {
  if (content.type === "text") {
    await axios.post(`${TELEGRAM_API}/sendMessage`, {
      chat_id: chatId,
      text: content.text
    });
  } else if (content.type === "image") {
    await axios.post(`${TELEGRAM_API}/sendPhoto`, {
      chat_id: chatId,
      photo: content.url
    });
  } else if (content.type === "buttons") {
    await axios.post(`${TELEGRAM_API}/sendMessage`, {
      chat_id: chatId,
      text: content.text,
      reply_markup: {
        inline_keyboard: content.buttons.map(b => [
          { text: b.label, callback_data: b.value }
        ])
      }
    });
  } else if (content.type === "input") {
    // Guardamos que el próximo mensaje del usuario es para este input
    pendingInputs.set(chatId, true);
    await axios.post(`${TELEGRAM_API}/sendMessage`, {
      chat_id: chatId,
      text: content.placeholder || "Escribe tu respuesta:"
    });
  }
}

// 🔹 Webhook que recibe mensajes de Telegram
app.post("/webhook/telegram", async (req, res) => {
  try {
    const message = req.body.message || req.body.callback_query;
    const chatId = message.chat.id;
    const userMessage = message.text || message.data;

    let payload = {
      sessionId: String(chatId),
      message: null,
      answer: null
    };

    // Si el usuario estaba respondiendo un input
    if (pendingInputs.get(chatId)) {
      payload.answer = userMessage;   // lo mandamos como "answer"
      pendingInputs.delete(chatId);
    } else {
      payload.message = userMessage;  // lo mandamos como "message"
    }

    // 🔹 Mandar lo que escribió a Typebot
    const typebotRes = await axios.post(TYPEBOT_WEBHOOK_URL, payload);
    const bubbles = typebotRes.data.messages || [];

    // 🔹 Mostrar lo que devuelve Typebot en Telegram
    for (const bubble of bubbles) {
      await sendTelegram(chatId, bubble);
    }

    res.send("ok");
  } catch (err) {
    console.error("Error:", err.response?.data || err.message);
    res.sendStatus(500);
  }
});

app.listen(3000, () => {
  console.log("Servidor escuchando en http://localhost:3000");
});
