const { writeText } = require("./openai");

const EMAIL_GREETING_PREFIX_RE =
  /^(hi|hello|hey|dear|hallo|guten (tag|morgen|abend)|gruezi|gruzi|bonjour|salut|cher|chere|hola|buen(as)? (dias|tardes|noches)|estimad[oa]s?|ola|ciao|buongiorno|buonasera|gentile|hej|hei|god dag|namaste|salam|merhaba|selam|kumusta)\b/i;
const EMAIL_SIGNOFF_PREFIX_RE =
  /^(best( regards)?|regards|kind regards|many thanks|thanks|thank you|cheers|sincerely|warmly|all the best|best wishes|mit freundlichen grussen|freundliche grusse|viele grusse|liebe grusse|besten dank|danke|danke schon|cordialement|bien a vous|meilleures salutations|salutations distinguees|merci|saludos|atentamente|un saludo|muchas gracias|gracias|cumprimentos|atenciosamente|obrigad[oa]s?|saudacoes|cordiali saluti|distinti saluti|saluti|grazie|met vriendelijke groet|vriendelijke groeten|bedankt|pozdrawiam|z powazaniem|dziekuje|med vanliga halsningar|vanliga halsningar|venlig hilsen|hilsen|mvh|terveisin|ystavallisin terveisin|kiitos)\b/i;

// Match greeting and sign-off phrases across languages and accented characters.
function normalizeEmailLineForMatch(line) {
  if (typeof line !== "string") {
    return "";
  }
  return line
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// Count the words in a possible greeting or closing line.
function countWordsForEmailLine(line) {
  if (typeof line !== "string") {
    return 0;
  }
  return line
    .replace(/[^\p{L}\p{N}'-]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

// Recognize a short salutation before adding one.
function looksLikeGreetingLine(line) {
  const normalized = normalizeEmailLineForMatch(line);
  if (!normalized) {
    return false;
  }
  if (EMAIL_GREETING_PREFIX_RE.test(normalized)) {
    return true;
  }

  const trimmed = line.trim();
  const wordCount = countWordsForEmailLine(trimmed);
  const subjectLike = /^(subject|betreff|objet|asunto|oggetto)\s*:/i.test(normalized);
  const bulletLike = /^[-*]\s/.test(trimmed);
  return !subjectLike && !bulletLike && wordCount > 0 && wordCount <= 8 && /[,;:]$/.test(trimmed);
}

// Recognize an existing closing or the sender’s own name.
function looksLikeSignoffLine(line) {
  const normalized = normalizeEmailLineForMatch(line);
  if (!normalized) {
    return false;
  }
  if (EMAIL_SIGNOFF_PREFIX_RE.test(normalized)) {
    return true;
  }

  const trimmed = line.trim();
  const wordCount = countWordsForEmailLine(trimmed);
  const bulletLike = /^[-*]\s/.test(trimmed);
  return !bulletLike && wordCount > 0 && wordCount <= 6 && /[,;:]$/.test(trimmed);
}

// Retain a complete draft and supply only missing email structure.
function ensureEmailShape(emailText, senderName) {
  const text = typeof emailText === "string" ? emailText.trim() : "";
  if (!text) {
    return "";
  }

  const lines = text.split(/\r?\n/);
  const nonEmptyLines = lines.map((line) => line.trim()).filter(Boolean);
  const firstNonEmpty = nonEmptyLines[0] || "";
  const hasGreeting = looksLikeGreetingLine(firstNonEmpty);
  const hasSignoff = nonEmptyLines
    .slice(Math.max(0, nonEmptyLines.length - 6))
    .some((line) => looksLikeSignoffLine(line));

  let shaped = text;
  if (!hasGreeting) {
    shaped = `Hi,\n\n${shaped}`;
  }

  if (!hasSignoff) {
    shaped = `${shaped}\n\nBest,`;
    if (senderName) {
      shaped = `${shaped}\n${senderName}`;
    }
  } else if (senderName) {
    const normalizedSenderName = normalizeEmailLineForMatch(senderName);
    const normalizedTail = shaped
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(-8)
      .map((line) => normalizeEmailLineForMatch(line))
      .join("\n");
    if (!normalizedTail.includes(normalizedSenderName)) {
      shaped = `${shaped}\n${senderName}`;
    }
  }

  return shaped.trim();
}

// Send the original words and optional sender name to the selected email model.
async function formatEmailText(settings, rawText, senderNameOverride = "") {
  if (!settings.apiKey) {
    throw new Error("Add an OpenAI API key in AI writing.");
  }

  const dictatedText = typeof rawText === "string" ? rawText.trim() : "";
  if (!dictatedText) {
    throw new Error("No text available to format as an email.");
  }

  const senderName =
    typeof senderNameOverride === "string" && senderNameOverride.trim()
      ? senderNameOverride.trim().slice(0, 120)
      : settings.emailSenderName || "";

  const systemPrompt = [
    "You transform rough dictated notes into polished, send-ready emails.",
    "Keep the original intent and factual content.",
    "Tone: friendly, relatable, a little quirky, while staying professional.",
    "Structure the email clearly. Use short bullet points only when they improve clarity.",
    "Always include exactly one greeting at the top and exactly one closing sign-off.",
    "Match the language of the dictated notes for the full email, including greeting and sign-off.",
    "Do not mix languages unless the dictated notes explicitly do so.",
    "Return plain text only. No markdown code fences."
  ].join(" ");

  const senderLine = senderName ? senderName : "(not provided)";
  const userPrompt = [
    `Sender name for signature: ${senderLine}`,
    "",
    "Dictated thoughts to convert:",
    dictatedText,
    "",
    "Produce only the final email text."
  ].join("\n");

  const draft = await writeText(
    settings.apiKey,
    settings.emailModel,
    systemPrompt,
    userPrompt,
    "Email drafting"
  );
  return ensureEmailShape(draft, senderName);
}

// Separate a spoken task from its supporting notes for the writing model.
function splitGeneralPurposeInstruction(rawText) {
  const text = typeof rawText === "string" ? rawText.trim() : "";
  if (!text) {
    return { task: "", source: "", inferred: false };
  }

  const candidates = [
    { pattern: /\n{2,}/u, maxTaskWords: 48 },
    { pattern: /\r?\n/u, maxTaskWords: 32 },
    { pattern: /[.!?]\s+/u, maxTaskWords: 28 },
    { pattern: /:\s+/u, maxTaskWords: 20 }
  ];

  for (const candidate of candidates) {
    const match = candidate.pattern.exec(text);
    if (!match || typeof match.index !== "number") {
      continue;
    }

    const splitAt = match.index + match[0].length;
    const task = text.slice(0, splitAt).trim();
    const source = text.slice(splitAt).trim();
    if (!task || !source || countWordsForEmailLine(task) > candidate.maxTaskWords) {
      continue;
    }

    return { task, source, inferred: true };
  }

  return { task: text, source: "", inferred: false };
}

// Follow the spoken instruction, using the same model fallbacks as email.
async function formatGeneralPurposeText(settings, rawText) {
  if (!settings.apiKey) {
    throw new Error("Add an OpenAI API key in AI writing.");
  }

  const dictatedText = typeof rawText === "string" ? rawText.trim() : "";
  if (!dictatedText) {
    throw new Error("No text available for the general-purpose task.");
  }

  const inferredSplit = splitGeneralPurposeInstruction(dictatedText);

  const systemPrompt = [
    "You transform dictated notes into a final output based on a spoken task.",
    "The beginning of the transcript states the task or command.",
    "The later portion contains the source material, details, or rough blob that should be transformed to satisfy that task.",
    "Infer the boundary carefully. Prefer the earliest sentence or section as the task unless the transcript clearly indicates a different split.",
    "Reorganize, rewrite, translate, structure, summarize, or otherwise transform the source material exactly as requested.",
    "Preserve factual content unless the task explicitly asks to change it.",
    "Return only the final result in plain text. No explanations, no markdown code fences."
  ].join(" ");

  const userPrompt = [
    `Inferred task: ${inferredSplit.task || "(not confidently separated)"}`,
    "",
    "Inferred source material:",
    inferredSplit.source || "(could not confidently separate source material; infer it from the full transcript below)",
    "",
    "Full transcript:",
    dictatedText,
    "",
    "If the inferred split looks wrong, fix it silently and produce only the final output."
  ].join("\n");

  return writeText(
    settings.apiKey,
    settings.generalModel,
    systemPrompt,
    userPrompt,
    "General-purpose drafting"
  );
}

module.exports = { formatEmailText, formatGeneralPurposeText };
