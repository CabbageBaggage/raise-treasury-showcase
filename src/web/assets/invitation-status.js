const panel = document.querySelector('[data-invitation-status]');
if (panel && panel.dataset.terminal !== 'true') {
  const deadline = Date.now() + 75000;
  const title = panel.querySelector('[data-delivery-title]');
  const message = panel.querySelector('[data-delivery-message]');
  async function check() {
    try {
      const response = await fetch(panel.dataset.invitationStatus, { cache: 'no-store', signal: AbortSignal.timeout(5000) });
      if (!response.ok) return;
      const state = await response.json();
      title.textContent = state.title;
      message.textContent = state.message;
      if (state.terminal) return;
    } catch { /* Keep the last known status if the connection is interrupted. */ }
    if (Date.now() < deadline) setTimeout(check, 1000);
    else message.textContent += ' Refresh this page later to check delivery.';
  }
  check();
}
