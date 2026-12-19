// Keep a conflict visible near the field even when the main status bar is off screen.
function shortcutWarning(message) {
  const notice = document.getElementById("shortcutNotice");
  notice.textContent = message;
  notice.hidden = !message;
}

// Bind the same shortcut editor to the four fields in either settings window.
function bindShortcutFields({ save, setStatus }) {
  const mac = Boolean(window.dictatorAPI.checkAccessibilityPermission);
  const fields = [
    ["shortcut", "Dictation", "wave"],
    ["videoShortcut", "Screen recording", "screen"],
    ["emailShortcut", "Email", "email"],
    ["generalShortcut", "Ask AI", "spark"]
  ];
  const saved = {};

  // Keep existing accelerator strings in settings, but display familiar platform key names.
  function display(value) {
    return value.replace("CommandOrControl", mac ? "Command" : "Ctrl")
      .replace("Control", "Ctrl").replace("Alt", mac ? "Option" : "Alt").replaceAll("+", " + ");
  }

  // Accept a single function key or a modifier chord. The physical key works with Option on macOS.
  function accelerator(event) {
    if (/^(Backspace|Delete)$/.test(event.key)) return "";
    const tokens = [];
    if (event.metaKey) tokens.push(mac ? "Command" : "Super");
    if (event.ctrlKey) tokens.push("Control");
    if (event.altKey) tokens.push("Alt");
    if (event.shiftKey) tokens.push("Shift");
    const key = /^[a-z0-9]$/i.test(event.key) ? event.key.toUpperCase() : event.code.replace(/^(Key|Digit)/, "");
    if (/^F([1-9]|1\d|2[0-4])$/.test(key) || (tokens.length && /^[A-Z0-9]$/.test(key))) {
      return [...tokens, key].join("+");
    }
    return null;
  }

  for (const [key, label, icon] of fields) {
    const suffix = key[0].toUpperCase() + key.slice(1);
    document.getElementById("keys").insertAdjacentHTML("beforeend", `
      <div class="row">
        <label for="${key}"><svg aria-hidden="true"><use href="icons.svg#${icon}"/></svg>${label}</label>
        <div class="shortcut">
          <input id="${key}" class="shortcut-input" readonly placeholder="None" aria-describedby="shortcutNotice">
          <button id="clear${suffix}" aria-label="Remove ${label} shortcut" class="shortcut-clear">
            <svg aria-hidden="true"><use href="icons.svg#close"/></svg>
          </button>
        </div>
      </div>`);
    const input = document.getElementById(key);
    const clear = input.nextElementSibling;

    // Restore the actual saved value after failure, including previously disabled shortcuts.
    async function change(value) {
      input.blur();
      input.disabled = clear.disabled = true;
      try {
        const result = await save({ [key]: value });
        loadShortcuts(result);
        renderStudio();
        setStatus(`${label} shortcut ${value ? "updated" : "removed"}.`, "idle");
      } catch (error) {
        shortcutWarning(error.message.replace(/^Error invoking remote method '[^']*': Error: /, ""));
      } finally {
        input.value = display(saved[key] || "");
        input.disabled = clear.disabled = false;
      }
    }

    input.addEventListener("focus", () => {
      input.value = "";
      input.placeholder = "Press keys";
      input.classList.add("listening");
      setStatus("Press a shortcut. Delete removes it and Esc keeps it.", "idle");
    });
    input.addEventListener("blur", () => {
      input.value = display(saved[key] || "");
      input.placeholder = "None";
      input.classList.remove("listening");
    });
    input.addEventListener("keydown", event => {
      if (event.key === "Tab") return;
      event.preventDefault();
      if (event.repeat || ["Meta", "Control", "Alt", "Shift"].includes(event.key)) return;
      if (["Enter", "Escape"].includes(event.key)) {
        input.blur();
        setStatus("Ready.", "idle");
        return;
      }
      const next = accelerator(event);
      if (next === null) shortcutWarning("Use F1–F24 or a modifier with a letter or number.");
      else void change(next);
    });
    clear.addEventListener("click", () => void change(""));
  }

  // Show a startup conflict even when another mode has a working fallback.
  function loadShortcuts(settings) {
    const warnings = [];
    for (const [key, label] of fields) {
      const input = document.getElementById(key);
      saved[key] = settings[key] || "";
      const value = display(saved[key]);
      input.value = value;
      const active = settings.activeShortcuts[key];
      if (saved[key] && display(active || "") !== value) {
        warnings.push(active ? `${label} uses ${display(active)} because ${value} was unavailable.` :
          `${label} shortcut ${value} is unavailable. Choose another shortcut.`);
      }
    }
    shortcutWarning(warnings.join(" "));
  }
  return loadShortcuts;
}
