const express = require("express");
const fs = require("fs");
const path = require("path");
const { google } = require("googleapis");

const app = express();
const PORT = process.env.PORT || 3000;


const CREDENTIALS_PATH = path.join(__dirname, "credentials.json");
const TOKEN_PATH = path.join(__dirname, "token.json");

// ✅ para poder mover a papelera
const SCOPES = ["https://www.googleapis.com/auth/gmail.modify"];

/* ================= CONFIG FINAL ================= */

// ✅ REMITENTE REAL EXACTO
const GMAIL_FILTER = "from:info@account.netflix.com newer_than:2h";

// ✅ FRASES REALES DE NETFLIX (LOGIN / HOGAR)
const REQUIRED_PHRASES = [
  "tu código de acceso",
  "código de acceso temporal",
  "ingresa este código para iniciar sesión",
  "escribe este código para iniciar sesión",
  "iniciar sesión",
  "hogar",
  "actualizar tu hogar",
  "¿solicitaste actualizar tu hogar con netflix?"
];

// ✅ TIEMPO ANTES DE LIMPIAR (ej: 2 minutos)
const CLEANUP_DELAY_MS = 15 * 60 * 1000;

/* ================================================ */

app.use(express.static(path.join(__dirname, "public")));

/* ================= HELPERS ================= */

function loadCredentials() {
  if (fs.existsSync(CREDENTIALS_PATH)) {
    return JSON.parse(fs.readFileSync(CREDENTIALS_PATH, "utf8"));
  }
  // Fallback to Env Vars
  if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
    return {
      web: {
        client_id: process.env.GOOGLE_CLIENT_ID,
        client_secret: process.env.GOOGLE_CLIENT_SECRET,
        redirect_uris: [process.env.GOOGLE_REDIRECT_URI || "http://localhost:3000/oauth2callback"]
      }
    };
  }
  throw new Error("No credentials found (neither credentials.json nor Environment Variables)");
}

function loadToken() {
  if (fs.existsSync(TOKEN_PATH)) {
    return JSON.parse(fs.readFileSync(TOKEN_PATH, "utf8"));
  }
  // Fallback to Env Vars (Expects raw JSON string in GOOGLE_TOKEN env var if needed, or handle differently)
  // For now, prompt re-auth if no token file
  return null;
}

function saveToken(token) {
  // Try to save to file if possible (local dev), otherwise log/warn
  try {
     fs.writeFileSync(TOKEN_PATH, JSON.stringify(token, null, 2));
  } catch (err) {
     console.log("⚠️ Could not save token to file (readonly fs?):", err.message);
  }
}

function getOAuthClient() {
  const creds = loadCredentials();
  const c = creds.web || creds.installed;
  return new google.auth.OAuth2(c.client_id, c.client_secret, c.redirect_uris[0]);
}

async function getGmail() {
  const token = loadToken();
  if (!token) return null;
  const auth = getOAuthClient();
  auth.setCredentials(token);
  return google.gmail({ version: "v1", auth });
}

function decodeBase64(data) {
  return Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
}

function findPart(payload, type) {
  if (!payload) return null;
  if (payload.mimeType === type && payload.body?.data) {
    return decodeBase64(payload.body.data);
  }
  if (payload.parts) {
    for (const p of payload.parts) {
      const found = findPart(p, type);
      if (found) return found;
    }
  }
  return null;
}

function header(headers, name) {
  const h = (headers || []).find(x => String(x.name).toLowerCase() === name.toLowerCase());
  return h ? h.value : "";
}

/* ================= ROUTES ================= */

app.get("/auth", (req, res) => {
  const auth = getOAuthClient();
  const url = auth.generateAuthUrl({
    access_type: "offline",
    scope: SCOPES,
    prompt: "consent"
  });
  res.redirect(url);
});

app.get("/oauth2callback", async (req, res) => {
  const auth = getOAuthClient();
  const { tokens } = await auth.getToken(req.query.code);
  saveToken(tokens);
  res.send("<h2>✅ Gmail conectado. Puedes cerrar esta ventana.</h2>");
});

app.get("/api/emails", async (req, res) => {
  const gmail = await getGmail();
  if (!gmail) return res.status(401).json({ error: "No autorizado" });

  // 🔍 FILTRO: SOLO Netflix por remitente + tiempo
  const q = `${GMAIL_FILTER}`;

  const list = await gmail.users.messages.list({
    userId: "me",
    q,
    maxResults: 20
  });

  const emails = [];

  for (const msg of list.data.messages || []) {
    const full = await gmail.users.messages.get({
      userId: "me",
      id: msg.id,
      format: "full"
    });

    const payload = full.data.payload;

    let html = findPart(payload, "text/html");
    if (!html) {
      const text = findPart(payload, "text/plain") || "";
      html = `<pre>${text}</pre>`;
    }

    const subjectRaw = header(payload.headers, "Subject") || "";
    const fromRaw = header(payload.headers, "From") || "";
    const dateRaw = header(payload.headers, "Date") || "";

    const subject = subjectRaw.toLowerCase();
    const body = html.toLowerCase();

    // ✅ filtro real por contenido
    const match = REQUIRED_PHRASES.some(p => subject.includes(p) || body.includes(p));
    if (!match) continue;

    // Guardamos el id para limpiar después
    emails.push({
      id: msg.id,
      subject: subjectRaw,
      from: fromRaw,
      date: dateRaw,
      html
    });
  }

  // ✅ Respondemos SIN borrar todavía (para que ambos lo vean)
  const safeEmails = emails.map(({ id, ...rest }) => rest);
  res.json({ emails: safeEmails });

  // 🧹 Limpieza con delay (después de X ms)
  if (emails.length) {
    const idsToTrash = emails.map(e => e.id);

    setTimeout(async () => {
      try {
        // Reusar el mismo gmail client funciona mientras el proceso esté vivo
        for (const id of idsToTrash) {
          try {
            await gmail.users.messages.trash({ userId: "me", id });
          } catch (err) {
            console.log("No se pudo mandar a papelera:", id, err?.message || err);
          }
        }
      } catch (e) {
        console.log("Error en limpieza:", e?.message || e);
      }
    }, CLEANUP_DELAY_MS);
  }
});

app.listen(PORT, () => {
  console.log("Server running on port", PORT);
});

