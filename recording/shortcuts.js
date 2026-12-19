// The two desktop builds use the same preference keys, defaults and conflict rules.
const modes = [
  { mode: "dictation", key: "shortcut", fallback: "CommandOrControl+Shift+D" },
  { mode: "email", key: "emailShortcut", fallback: "CommandOrControl+Shift+E", alternate: "CommandOrControl+Alt+E" },
  { mode: "general", key: "generalShortcut", fallback: "CommandOrControl+Shift+G", alternate: "CommandOrControl+Alt+G" },
  { mode: "video", key: "videoShortcut", fallback: "CommandOrControl+Alt+R" }
];

// Resolve aliases before checking for conflicts, including shortcuts saved by older versions.
function identity(value) {
  const mac = process.platform === "darwin";
  const aliases = { commandorcontrol: mac ? "command" : "control", ctrl: "control", option: "alt",
    meta: mac ? "command" : "super", super: mac ? "command" : "super" };
  const tokens = value.toLowerCase().split("+");
  const key = tokens.pop();
  const modifiers = tokens.map(token => aliases[token] || token);
  if (!/^f([1-9]|1\d|2[0-4])$/.test(key) && !(modifiers.length && /^[a-z0-9]$/.test(key))) return "";
  if (modifiers.some(token => !["command", "control", "alt", "shift", "super"].includes(token))) return "";
  if (new Set(modifiers).size !== modifiers.length) return "";
  return [...modifiers.sort(), key].join("+");
}

// Preserve deliberate blanks. A new default must never displace an existing assignment.
function normalizeShortcuts(raw) {
  const used = new Set();
  const result = {};
  for (const { key, fallback, alternate } of modes) {
    const requested = typeof raw[key] === "string" ? raw[key].trim() : fallback;
    const candidates = requested ? [requested, fallback, alternate] : [];
    result[key] = candidates.find(value => value && identity(value) && !used.has(identity(value))) || "";
    if (result[key]) used.add(identity(result[key]));
  }
  return result;
}

// Own only the four mode shortcuts. Escape and Return belong to the recording state.
function createShortcuts(globalShortcut, toggle) {
  const active = new Map();

  // Register the replacement first so a conflict never loses the previous binding.
  function register(mode, value) {
    const previous = active.get(mode);
    if (previous && identity(previous) === identity(value)) return true;
    if (value && !globalShortcut.register(value, () => toggle(mode))) return false;
    if (previous) globalShortcut.unregister(previous);
    if (value) active.set(mode, value);
    else active.delete(mode);
    return true;
  }

  // Try saved values before fallbacks so a fallback cannot steal another mode's hotkey.
  function start(settings) {
    for (const { mode, key } of modes) register(mode, settings[key]);
    for (const { mode, key, fallback, alternate } of modes) {
      if (active.has(mode) || !settings[key]) continue;
      for (const candidate of [fallback, alternate]) {
        if (candidate && !globalShortcut.isRegistered(candidate) && register(mode, candidate)) break;
      }
    }
  }

  // Each field saves independently. Keep the active binding in sync even if saving fails.
  async function save(current, updates, saveConfig) {
    const changes = modes.filter(({ key }) => typeof updates[key] === "string");
    if (!changes.length) return saveConfig(current);
    if (changes.length !== 1) throw new Error("Change one shortcut at a time.");
    const { mode, key } = changes[0];
    const value = updates[key].trim();
    if (value && !identity(value)) throw new Error("Use F1–F24 or a modifier with a letter or number.");
    if (value && modes.some(item => item.mode !== mode &&
      [current[item.key], active.get(item.mode)].some(other => other && identity(other) === identity(value)))) {
      throw new Error("That shortcut is already assigned to another recording mode.");
    }
    const previous = active.get(mode) || "";
    if (!register(mode, value)) throw new Error(`Could not register ${value}. Try another shortcut.`);
    try {
      return await saveConfig({ ...current, [key]: value });
    } catch (error) {
      register(mode, previous);
      throw error;
    }
  }

  // Never expose unrelated settings, such as the API key, in the shortcut response.
  function snapshot(settings) {
    return {
      ...normalizeShortcuts(settings),
      activeShortcuts: Object.fromEntries(modes.map(({ mode, key }) => [key, active.get(mode)]))
    };
  }

  return { start, save, snapshot, active };
}

module.exports = { createShortcuts, normalizeShortcuts, modes };
