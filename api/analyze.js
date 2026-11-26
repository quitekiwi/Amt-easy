// Vercel serverless function: keeps the Gemini API key on the server.
// The browser sends only the letter text and/or photos and the chosen language; the
// prompt is built here so this endpoint can't be used as a general AI proxy.
// Nothing is stored or logged.

const MODEL = "gemini-3.5-flash-lite";
// Keep CHAR_LIMIT and MAX_PHOTOS in sync with src/App.jsx.
const CHAR_LIMIT = 12000;
const MAX_PHOTOS = 3;
const PHOTO_MAX_CHARS = 1300000; // base64 length per photo
const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"];

const LANGUAGES = [
  "English", "German", "Arabic", "Turkish", "Ukrainian", "Russian", "Romanian",
  "Polish", "French", "Spanish", "Italian", "Portuguese", "Persian", "Dari", "Pashto",
  "Kurdish (Kurmanji)", "Serbian", "Croatian", "Bosnian", "Bulgarian", "Greek",
  "Vietnamese", "Hindi", "Somali", "Amharic", "Tigrinya", "Swedish",
];

// How each language is named to the model, where the plain name is ambiguous.
const PROMPT_NAMES = {
  Dari: "Dari (Afghan Persian, as written in Afghanistan)",
  Pashto: "Pashto",
  Serbian: "Serbian (Cyrillic script)",
  "Kurdish (Kurmanji)": "Kurdish (Kurmanji, Latin script)",
};

// The answer's shape, enforced by Gemini so every run returns the same fields.
// Urgency is NOT asked of the model: it is worked out below from the dates.
const RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    summary: { type: "STRING" },
    document_type: { type: "STRING" },
    deadlines: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          date: { type: "STRING", nullable: true },
          within_days: { type: "INTEGER", nullable: true },
          description: { type: "STRING" },
        },
        required: ["date", "within_days", "description"],
        propertyOrdering: ["date", "within_days", "description"],
      },
    },
    action_items: { type: "ARRAY", items: { type: "STRING" } },
    documents_to_bring: { type: "ARRAY", items: { type: "STRING" } },
    important_numbers: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: { label: { type: "STRING" }, value: { type: "STRING" } },
        required: ["label", "value"],
        propertyOrdering: ["label", "value"],
      },
    },
    office_info: {
      type: "OBJECT",
      properties: {
        name: { type: "STRING", nullable: true },
        address: { type: "STRING", nullable: true },
        room: { type: "STRING", nullable: true },
        date: { type: "STRING", nullable: true },
        time: { type: "STRING", nullable: true },
      },
      required: ["name", "address", "room", "date", "time"],
      propertyOrdering: ["name", "address", "room", "date", "time"],
    },
  },
  required: ["summary", "document_type", "deadlines", "action_items", "documents_to_bring", "important_numbers", "office_info"],
  propertyOrdering: ["summary", "document_type", "deadlines", "action_items", "documents_to_bring", "important_numbers", "office_info"],
};

function buildPrompt(text, languageCode, photoCount) {
  const language = PROMPT_NAMES[languageCode] || languageCode;
  const source = photoCount
    ? "The German document is shown in the attached photo" + (photoCount > 1 ? "s (" + photoCount + " pages, in order)" : "") + ". Read the German text from the photo" + (photoCount > 1 ? "s" : "") + " carefully; if any part is unreadable, say so in the summary instead of guessing." + (text.trim() ? " The user also added this text:\n" + text : "")
    : "German document:\n" + text;
  return [
    "You are Amt-Easy, a specialist in translating German bureaucratic documents into plain, clear language for international residents.",
    "Analyze the German document below and fill in the JSON fields exactly as described. Only use facts written in the document; never guess or add facts.",
    "",
    "- summary: 2-3 plain sentences: what the letter is and what the reader must do.",
    "- document_type: a short name for the kind of letter.",
    "- deadlines: one entry for every date on or by which the reader must do something, including appointments, in date order. \"date\" is the exact date written as YYYY-MM-DD (for example 2027-03-15), or null if the document gives no exact date. \"within_days\" is the number of days when the document gives a period instead (for example \"innerhalb von 14 Tagen\" = 14, \"innerhalb von 2 Wochen\" = 14, \"innerhalb eines Monats\" = 30), otherwise null. \"description\" says what must be done, without repeating the date.",
    "- action_items: one item for each separate step the reader must take, in the order they happen. Going to an appointment together with the documents to bring for it is ONE step (the documents are listed separately, do not list them here). No general advice, no repeats of the summary.",
    "- documents_to_bring: each document or item the reader must bring or send, one per entry, in the order the document lists them, translated into " + language + ".",
    "- important_numbers: ALL reference numbers, file numbers, case numbers, tax IDs, IBANs and phone numbers in the document; label says what the number is. Do not skip any. Use [] if there are none.",
    "- office_info: name = the office; address = street address only if the document writes one, otherwise null; room = room number only (for example \"204\"); date = appointment date as YYYY-MM-DD; time = appointment time as 24-hour HH:MM (for example 10:30). Use null for anything not in the document.",
    "",
    "Write ALL text values in " + language + ", including every list item (only names of offices may stay in German). Dates and times always use the formats above, never words. Use [] or null when a section has nothing.",
    "",
    source,
  ].join("\n");
}

// ── Making the answer the same every time ──
// The model only reads the letter; the app decides the date format and the urgency.

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

// Accepts YYYY-MM-DD (and, just in case, DD.MM.YYYY); anything else becomes null.
function cleanDate(value) {
  if (typeof value !== "string") return null;
  const v = value.trim();
  let m = v.match(ISO_DATE);
  let y, mo, d;
  if (m) [, y, mo, d] = m.map(Number);
  else if ((m = v.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/))) [, d, mo, y] = m.map(Number);
  else return null;
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return null;
  return date.toISOString().slice(0, 10);
}

function cleanTime(value) {
  if (typeof value !== "string") return null;
  const m = value.match(/(\d{1,2})[:.](\d{2})/);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return value.trim() || null;
  return m[1].padStart(2, "0") + ":" + m[2];
}

const cleanText = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
const cleanList = (v) => (Array.isArray(v) ? v.map(cleanText).filter(Boolean) : []);

// Today in Germany, as YYYY-MM-DD.
const berlinToday = () => new Date().toLocaleDateString("en-CA", { timeZone: "Europe/Berlin" });
const daysBetween = (fromIso, toIso) => Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 86400000);

// The urgency rule (one rule, no guessing):
//   high   = something is due within 14 days, or a date has already passed
//   medium = there is a deadline or appointment, but further away
//   low    = nothing to do by a date (information only)
const URGENT_DAYS = 14;
function urgencyFor(deadlines, appointmentDate, today) {
  const days = [];
  for (const d of deadlines) {
    if (d.date) days.push(daysBetween(today, d.date));
    else if (Number.isInteger(d.within_days)) days.push(d.within_days);
  }
  if (appointmentDate) days.push(daysBetween(today, appointmentDate));
  if (days.length === 0) return deadlines.length ? "medium" : "low";
  return Math.min(...days) <= URGENT_DAYS ? "high" : "medium";
}

function normalize(raw, today = berlinToday()) {
  const deadlines = (Array.isArray(raw.deadlines) ? raw.deadlines : [])
    .filter((d) => d && cleanText(d.description))
    .map((d) => ({
      date: cleanDate(d.date),
      within_days: Number.isInteger(d.within_days) && d.within_days > 0 ? d.within_days : null,
      description: cleanText(d.description),
    }))
    .sort((a, b) => (a.date && b.date ? a.date.localeCompare(b.date) : a.date ? -1 : b.date ? 1 : 0));
  const office = raw.office_info && typeof raw.office_info === "object" ? raw.office_info : {};
  const office_info = {
    name: cleanText(office.name),
    address: cleanText(office.address),
    room: cleanText(office.room),
    date: cleanDate(office.date),
    time: cleanTime(office.time),
  };
  return {
    summary: cleanText(raw.summary),
    document_type: cleanText(raw.document_type),
    urgency: urgencyFor(deadlines, office_info.date, today),
    deadlines,
    action_items: cleanList(raw.action_items),
    documents_to_bring: cleanList(raw.documents_to_bring),
    important_numbers: (Array.isArray(raw.important_numbers) ? raw.important_numbers : [])
      .filter((n) => n && cleanText(n.value))
      .map((n) => ({ label: cleanText(n.label) || "", value: cleanText(n.value) })),
    office_info,
  };
}

export { normalize, urgencyFor, cleanDate, buildPrompt };

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const { text = "", language, images = [] } = req.body || {};
  if (typeof text !== "string" || !Array.isArray(images)) {
    return res.status(400).json({ error: "Invalid request" });
  }
  if (!text.trim() && images.length === 0) {
    return res.status(400).json({ error: "No document text provided" });
  }
  if (images.length > MAX_PHOTOS) {
    return res.status(400).json({ error: "Too many photos" });
  }
  for (const img of images) {
    if (!img || !PHOTO_TYPES.includes(img.mimeType) || typeof img.data !== "string" || !/^[A-Za-z0-9+/=]+$/.test(img.data)) {
      return res.status(400).json({ error: "Invalid photo" });
    }
    if (img.data.length > PHOTO_MAX_CHARS) {
      return res.status(413).json({ error: "Photo is too large" });
    }
  }
  if (text.length > CHAR_LIMIT) {
    return res.status(413).json({ error: "Document text is too long" });
  }
  if (!LANGUAGES.includes(language)) {
    return res.status(400).json({ error: "Unsupported language" });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: "Server is missing its API key" });
  }

  try {
    const response = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/" + MODEL + ":generateContent",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({
          contents: [{
            parts: [
              { text: buildPrompt(text, language, images.length) },
              ...images.map((img) => ({ inlineData: { mimeType: img.mimeType, data: img.data } })),
            ],
          }],
          // As repeatable as Gemini allows: no randomness, fixed seed, fixed JSON shape.
          generationConfig: {
            temperature: 0,
            topK: 1,
            topP: 1,
            seed: 7,
            candidateCount: 1,
            responseMimeType: "application/json",
            responseSchema: RESPONSE_SCHEMA,
          },
        }),
      }
    );

    const data = await response.json();
    if (!response.ok) {
      // Log Google's reason (never the letter text) to the Vercel function logs.
      console.error("Gemini error", response.status, data?.error?.status, data?.error?.message);
      return res.status(response.status === 429 ? 429 : 502).json({ error: "AI service error" });
    }

    const result = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    let parsed;
    try {
      parsed = JSON.parse(result.replace(/```json|```/g, "").trim());
    } catch {
      // Not JSON: pass it on as before; the page shows it as plain text.
      return res.status(200).json({ text: result });
    }
    return res.status(200).json({ text: JSON.stringify(normalize(parsed)) });
  } catch (err) {
    console.error("Gemini unreachable", err?.message);
    return res.status(502).json({ error: "AI service unreachable" });
  }
}
