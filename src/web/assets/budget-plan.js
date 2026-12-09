const plan = document.getElementById('budget-plan');
if (plan) {
  const status = document.getElementById('budget-save-status');
  const revert = document.getElementById('budget-revert');
  const publish = document.querySelector('button[form="budget-plan"]');
  let dirty = false;
  let unpublished = plan.dataset.unpublished === 'true';
  let timer;
  let running;
  let publishing = false;
  let conflict = false;
  async function save() {
    if (running) { await running; if (dirty && !conflict) return save(); return; }
    if (!dirty || conflict) return;
    const payload = new URLSearchParams(new FormData(plan));
    dirty = false;
    status.textContent = 'Saving draft…';
    running = (async () => {
      try {
        const response = await fetch('/budget/draft', {method:'POST', body:payload, credentials:'same-origin'});
        const result = await response.json();
        if (!response.ok) { conflict = response.status === 409; throw new Error(result.error || 'Draft could not be saved.'); }
        plan.elements.workspaceRevision.value = result.version;
        unpublished = true;
        if (revert) { revert.hidden = false; revert.elements.workspaceRevision.value = result.version; }
        status.textContent = dirty ? 'Saving draft…' : 'Draft saved — unpublished changes';
      } catch (error) {
        dirty = true;
        status.textContent = `${error.message} ${conflict ? 'Reload to continue.' : 'Your changes are still on this page. Edit again or publish to retry.'}`;
      }
    })();
    await running;
    running = undefined;
  }
  const changed = event => {
    if (event.target.form !== plan || event.target.type === 'hidden') return;
    dirty = true;
    unpublished = true;
    status.textContent = 'Saving draft…';
    clearTimeout(timer);
    timer = setTimeout(save, 500);
  };
  document.addEventListener('input', changed);
  document.addEventListener('change', changed);
  window.addEventListener('online', () => { if (dirty) void save(); });
  window.addEventListener('beforeunload', event => {
    if (!dirty && !running) return;
    event.preventDefault();
    event.returnValue = '';
  });
  document.addEventListener('submit', async event => {
    if (event.target === revert || event.target.action?.endsWith('/budget/delete')) { dirty = false; return; }
    if (event.target !== plan) {
      if (dirty || running || unpublished) {
        event.preventDefault();
        status.textContent = 'Publish your draft changes before adding items or recording approval.';
        publish.focus();
      }
      return;
    }
    event.preventDefault();
    if (publishing) return;
    publishing = true;
    publish.disabled = true;
    clearTimeout(timer);
    await save();
    if (dirty || conflict) { publishing = false; publish.disabled = false; return; }
    status.textContent = 'Publishing changes…';
    plan.submit();
  });
  document.querySelectorAll('[data-budget-export]').forEach(link => link.addEventListener('click', event => {
    if (!unpublished && !dirty && !running) return;
    event.preventDefault();
    status.textContent = 'Publish changes to include your saved draft in the spreadsheet.';
    publish.focus();
  }));
}
