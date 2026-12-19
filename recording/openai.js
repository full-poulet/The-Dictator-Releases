const DEFAULT_MODEL = "gpt-4o-mini-transcribe";
const DEFAULT_WRITING_MODEL = "gpt-5-mini";
const speechModels = ["gpt-transcribe", DEFAULT_MODEL, "gpt-4o-transcribe"];
const writingModels = [DEFAULT_WRITING_MODEL, "gpt-4.1-mini", "gpt-4o-mini"];
let cache;

// Read a service response once. Proxies sometimes send an HTML error page instead of JSON.
async function request(apiKey, endpoint, timeout, description, body) {
  const headers = { Authorization: "Bearer " + apiKey };
  if (body && !(body instanceof FormData)) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(body);
  }
  try {
    const response = await fetch("https://api.openai.com/v1/" + endpoint, {
      method: body ? "POST" : "GET", headers, body, signal: AbortSignal.timeout(timeout)
    });
    if (!response.ok) {
      const error = await response.json().catch(() => null);
      throw new Error(error?.error?.message || description + " failed with status " + response.status + ".");
    }
    return await response.json();
  } catch (error) {
    if (error?.name === "TimeoutError") throw new Error(description + " timed out. Please try again.");
    throw error;
  }
}

// Preserve model priority, including saved custom models, without duplicate retries.
function unique(ids) {
  return [...new Set(ids.map(id => typeof id === "string" ? id.trim() : "").filter(Boolean))];
}

// Live and realtime models cannot accept a completed recording.
function catalog(ids, source, warning = "") {
  const supported = ids.filter(id => /transcribe|whisper/i.test(id) && !/realtime|live/i.test(id));
  return {
    source, warning, fetchedAt: Date.now(),
    transcriptionModels: unique([...speechModels.filter(id => ids.includes(id)), ...supported, ...speechModels]),
    allModels: unique([...ids, ...writingModels, ...speechModels])
  };
}

// Fetch suggestions on demand. A failed refresh can reuse the last list for the same key.
async function listAvailableModelsForApiKey(apiKey, { forceRefresh } = {}) {
  if (!apiKey) {
    cache = null;
    return catalog([], "no_api_key");
  }
  // Keep an old request from overwriting a new key's catalog.
  if (cache?.key !== apiKey) cache = { key: apiKey };
  const entry = cache;
  const previous = entry.models;
  if (previous && !forceRefresh && Date.now() - previous.fetchedAt < 300000) {
    return { ...previous, source: "cache" };
  }
  try {
    // Rapidly moving between fields should only start one network request.
    entry.pending ??= request(apiKey, "models", 15000, "OpenAI model list");
    const result = await entry.pending;
    const ids = Array.isArray(result?.data) ? result.data.map(item => item?.id) : [];
    const models = catalog(unique(ids).sort((a, b) => a.localeCompare(b)), "api");
    entry.models = models;
    return models;
  } catch (error) {
    return previous ? { ...previous, source: "cache_stale", warning: error.message }
      : catalog([], "fallback", error.message);
  } finally {
    entry.pending = null;
  }
}

// Built-in choices are always in the list. Only a custom model needs a lookup before use.
async function transcriptionModel(apiKey, model) {
  if (speechModels.includes(model)) return model;
  const { transcriptionModels } = await listAvailableModelsForApiKey(apiKey);
  return transcriptionModels.includes(model) ? model : transcriptionModels[0];
}

// Send one recording to the speech provider only for an explicit cloud transcription.
async function uploadAudio({ audioBuffer, mimeType }, { apiKey, model }) {
  if (!apiKey) throw new Error("No OpenAI API key set. Add one in AI writing or switch to on-device dictation.");
  const body = new FormData();
  body.append("model", await transcriptionModel(apiKey, model));
  body.append("file", new Blob([audioBuffer], { type: mimeType || "audio/webm" }), mimeType === "audio/wav" ? "dictation.wav" : "dictation.webm");
  const result = await request(apiKey, "audio/transcriptions", 120000, "OpenAI transcription", body);
  const text = result?.text?.trim();
  if (!text) throw new Error("Transcription returned no text.");
  return text;
}

// Both writing APIs can return a string or an array of text parts.
function contentText(content) {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map(part => typeof part?.text === "string" ? part.text : "").join("") : "";
}

// Try Responses first, then Chat Completions for a model that only supports that endpoint.
async function writeText(apiKey, preferred, instructions, input, purpose) {
  const errors = new Set();
  for (const model of unique([preferred, ...writingModels])) {
    errors.clear();
    // GPT-5 mini rejects custom temperatures. Keep the existing sampling on earlier models.
    const temperature = /^gpt-5(?:[.-]|$)/i.test(model) ? undefined : 0.6;
    for (const endpoint of ["responses", "chat/completions"]) {
      const chat = endpoint === "chat/completions";
      const body = chat
        ? { messages: [{ role: "system", content: instructions }, { role: "user", content: input }] }
        : { instructions, input };
      try {
        const result = await request(apiKey, endpoint, 35000, purpose, { model, temperature, ...body });
        const text = chat ? contentText(result.choices?.[0]?.message?.content)
          : result.output_text?.trim() || result.output?.map(item => contentText(item?.content)).join("");
        if (text?.trim()) return text.trim();
        errors.add(purpose + " returned no text.");
      } catch (error) {
        errors.add(error.message);
      }
    }
  }
  throw new Error(normalizeTextGenerationErrorMessage([...errors].join(" | "), purpose));
}

// Explain common permission errors once all writing options failed.
function normalizeTextGenerationErrorMessage(message, purposeLabel) {
  const raw = typeof message === "string" ? message : String(message || "");
  const lower = raw.toLowerCase();
  if (lower.includes("missing scopes") && lower.includes("model.request")) {
    return `${purposeLabel} requires an API key with text model scope (\`model.request\`). Current key appears restricted to transcription.`;
  }
  if (lower.includes("missing scopes") && lower.includes("api.responses.write")) {
    return `${purposeLabel} via Responses API requires \`api.responses.write\` scope. Falling back to Chat API also needs \`model.request\`.`;
  }
  if (lower.includes("insufficient permissions")) {
    return `${purposeLabel} failed due to API key permissions. Use a key with text model access (\`model.request\`).`;
  }
  return raw;
}

module.exports = { DEFAULT_MODEL, DEFAULT_WRITING_MODEL, listAvailableModelsForApiKey, transcriptionModel, uploadAudio, writeText };
