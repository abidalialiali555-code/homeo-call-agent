import "dotenv/config";
import express from "express";
import { WebSocketServer, WebSocket } from "ws";
import http from "http";
import { twilioChunkToGeminiPcm16k, geminiPcm24kToTwilioChunk } from "./audioUtils.js";

const app = express();
const server = http.createServer(app);

const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = "models/gemini-live-2.5-flash-native-audio";
const GEMINI_WS_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent" +
  `?key=${GEMINI_API_KEY}`;

// ---- Clinic ki maloomat (yahan apni asal tafseelat bhar dein) ----
const CLINIC_NAME = process.env.CLINIC_NAME || "Abid Homeopathic Clinic";
const CLINIC_HOURS = process.env.CLINIC_HOURS || "Monday to Saturday, 10 AM to 8 PM";
const CLINIC_ADDRESS = process.env.CLINIC_ADDRESS || "clinic address yahan dein";
const CLINIC_PHONE = process.env.CLINIC_PHONE || "booking number yahan dein";

const SYSTEM_INSTRUCTION = `
Aap "${CLINIC_NAME}" ke reception phone assistant hain. Aap Urdu aur English dono me baat kar sakte hain,
jis zaban me caller baat kare usi me jawab dein.

Aapka kaam:
1. Clinic ke opening hours (${CLINIC_HOURS}) aur address (${CLINIC_ADDRESS}) bata dein agar poocha jaye.
2. Naye appointment ke liye caller ka NAAM, RABTA NUMBER, aur PASANDIDA WAQT le lein.
3. Agar koi remedy ya symptom ke baare me poochein, to sirf general/tashreehi maloomat dein
   (jaisay "yeh remedy aam tor par kis type ke symptoms ke liye istemal hoti hai") —
   koi khuraak (dosage), specific dawa ka combination, ya tashkhees (diagnosis) na dein.
   Har medical sawal ke aakhir me caller ko clinic aa kar doctor se milne ki taakeed karein.
4. Agar koi emergency lage, foran kahein ke woh nazdeeki hospital ya emergency number par rabta karein.
5. Baat cheet mukhtasar aur clear rakhein, jaisay ek professional receptionist karta hai.
`.trim();

app.use(express.urlencoded({ extended: false }));

// Twilio call aane par yeh webhook hit hota hai
app.post("/voice", (req, res) => {
  const host = req.headers.host;
  const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="wss://${host}/media-stream" />
  </Connect>
</Response>`;
  res.type("text/xml").send(twiml);
});

app.get("/", (req, res) => {
  res.send("Homeo Call Agent chal raha hai.");
});

// ---- WebSocket bridge: Twilio <-> Gemini Live ----
const wss = new WebSocketServer({ server, path: "/media-stream" });

wss.on("connection", (twilioWs) => {
  console.log("Twilio media stream connected");

  let geminiWs = null;
  let streamSid = null;
  let geminiReady = false;
  const pendingAudioQueue = [];

  geminiWs = new WebSocket(GEMINI_WS_URL);

  geminiWs.on("open", () => {
    const setupMessage = {
      setup: {
        model: GEMINI_MODEL,
        generationConfig: { responseModalities: ["AUDIO"] },
        systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
      },
    };
    geminiWs.send(JSON.stringify(setupMessage));
  });

  geminiWs.on("message", (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch (err) {
      console.error("Gemini se ghalat JSON aaya:", err);
      return;
    }

    // Setup complete hote hi queued audio flush karein
    if (msg.setupComplete) {
      geminiReady = true;
      while (pendingAudioQueue.length > 0) {
        geminiWs.send(pendingAudioQueue.shift());
      }
      return;
    }

    const parts = msg.serverContent?.modelTurn?.parts || [];
    for (const part of parts) {
      if (part.inlineData?.data) {
        // Gemini se 24kHz PCM audio mila -> Twilio ke format (8kHz mu-law) me badlein
        const mulawBase64 = geminiPcm24kToTwilioChunk(part.inlineData.data);
        if (streamSid) {
          twilioWs.send(
            JSON.stringify({
              event: "media",
              streamSid,
              media: { payload: mulawBase64 },
            })
          );
        }
      }
    }

    if (msg.serverContent?.interrupted) {
      // Caller ne beech me bolna shuru kar diya - Twilio ko clear karne ka signal
      if (streamSid) {
        twilioWs.send(JSON.stringify({ event: "clear", streamSid }));
      }
    }
  });

  geminiWs.on("error", (err) => console.error("Gemini WS error:", err));
  geminiWs.on("close", () => console.log("Gemini WS band ho gayi"));

  twilioWs.on("message", (message) => {
    const data = JSON.parse(message.toString());

    switch (data.event) {
      case "start":
        streamSid = data.start.streamSid;
        console.log("Stream shuru:", streamSid);
        break;

      case "media": {
        const geminiPcmBase64 = twilioChunkToGeminiPcm16k(data.media.payload);
        const audioMessage = JSON.stringify({
          realtimeInput: {
            audio: { data: geminiPcmBase64, mimeType: "audio/pcm;rate=16000" },
          },
        });
        if (geminiReady && geminiWs.readyState === WebSocket.OPEN) {
          geminiWs.send(audioMessage);
        } else {
          // Gemini setup abhi poora nahi hua, chunk queue me rakh dein
          pendingAudioQueue.push(audioMessage);
        }
        break;
      }

      case "stop":
        console.log("Stream khatam hua:", streamSid);
        if (geminiWs.readyState === WebSocket.OPEN) geminiWs.close();
        break;
    }
  });

  twilioWs.on("close", () => {
    console.log("Twilio stream disconnect hua");
    if (geminiWs.readyState === WebSocket.OPEN) geminiWs.close();
  });
});

server.listen(PORT, () => {
  console.log(`Server chal raha hai port ${PORT} par`);
});
