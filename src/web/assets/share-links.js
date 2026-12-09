function copyFallback(input) {
  input.focus();
  input.select();
  input.setSelectionRange(0, input.value.length);
  return document.execCommand("copy");
}

// The page CSP forbids inline handlers, so confirmation lives here.
document.addEventListener("submit", (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  const message = form.dataset.confirm;
  if (typeof message === "string" && message !== "" && !window.confirm(message)) {
    event.preventDefault();
  }
});

document.addEventListener("click", async (event) => {
  const button = event.target instanceof Element ? event.target.closest("[data-copy-link]") : null;
  if (!(button instanceof HTMLButtonElement)) return;
  const input = document.getElementById(button.dataset.copyLink ?? "");
  if (!(input instanceof HTMLInputElement)) return;
  const status = document.getElementById(`${input.id}-status`);
  try {
    if (navigator.clipboard?.writeText !== undefined) await navigator.clipboard.writeText(input.value);
    else if (!copyFallback(input)) throw new Error("Copy unavailable");
    button.textContent = "Copied";
    if (status !== null) status.textContent = "Ready to paste.";
    window.setTimeout(() => {
      button.textContent = "Copy";
      if (status !== null) status.textContent = "";
    }, 2200);
  } catch {
    input.focus();
    input.select();
    if (status !== null) status.textContent = "Select the link and copy it manually.";
  }
});
