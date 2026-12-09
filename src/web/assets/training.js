export function feedbackForAnswer(selected, correct, explanation) {
  if (selected === "") {
    return { correct: false, lead: "Choose an answer first.", explanation: "" };
  }
  return selected === correct
    ? { correct: true, lead: "That’s right.", explanation }
    : { correct: false, lead: "Not quite — try again.", explanation };
}

const course = typeof document === "undefined" ? null : document.querySelector("[data-training-course]");

if (typeof HTMLFormElement !== "undefined" && course instanceof HTMLFormElement) {
  const steps = [...course.querySelectorAll("[data-training-step]")];
  const progressLabel = course.querySelector("[data-training-progress-label]");
  const progressCount = course.querySelector("[data-training-progress-count]");
  const progressBar = course.querySelector("[data-training-progress-bar]");
  let current = 0;

  const showStep = (index, focus = true) => {
    current = Math.max(0, Math.min(index, steps.length - 1));
    steps.forEach((step, stepIndex) => step.classList.toggle("is-current", stepIndex === current));

    const active = steps[current];
    const label = active?.getAttribute("data-step-label") ?? "Training";
    if (progressLabel) progressLabel.textContent = label;
    if (progressCount) progressCount.textContent = `${Math.round(((current + 1) / steps.length) * 100)}%`;
    if (progressBar instanceof HTMLElement) progressBar.style.width = `${((current + 1) / steps.length) * 100}%`;

    if (focus && active instanceof HTMLElement) {
      active.setAttribute("tabindex", "-1");
      active.focus({ preventScroll: true });
      window.scrollTo({ top: Math.max(0, active.getBoundingClientRect().top + window.scrollY - 130), behavior: "smooth" });
    }
  };

  const validateDetails = (step) => {
    const fields = [...step.querySelectorAll("input[required], select[required]")];
    for (const field of fields) {
      if (field instanceof HTMLInputElement || field instanceof HTMLSelectElement) {
        if (!field.reportValidity()) return false;
      }
    }
    return true;
  };

  const renderFeedback = (element, result) => {
    element.textContent = "";
    const lead = document.createElement("strong");
    lead.textContent = result.lead;
    element.append(lead);
    if (result.explanation) element.append(document.createTextNode(` ${result.explanation}`));
  };

  course.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;

    const back = target.closest("[data-training-back]");
    if (back) {
      showStep(current - 1);
      return;
    }

    const check = target.closest("[data-training-check]");
    if (check) {
      const step = steps[current];
      const question = step?.querySelector("[data-training-question]");
      const feedback = step?.querySelector("[data-training-feedback]");
      const selected = question?.querySelector("input[type=radio]:checked");
      const next = step?.querySelector("[data-training-next]");
      if (!(question instanceof HTMLElement) || !(feedback instanceof HTMLElement)) return;

      if (!(selected instanceof HTMLInputElement)) {
        const result = feedbackForAnswer("", "", "");
        feedback.className = "question-feedback incorrect";
        feedback.textContent = result.lead;
        const firstOption = question.querySelector("input[type=radio]");
        if (firstOption instanceof HTMLInputElement) firstOption.focus();
        return;
      }

      feedback.className = "question-feedback correct";
      renderFeedback(feedback, { correct: true, lead: "Answer recorded.", explanation: "You’ll see the result after finishing." });
      if (next instanceof HTMLButtonElement) {
        next.disabled = false;
        next.focus();
      }
      return;
    }

    const next = target.closest("[data-training-next]");
    if (next) {
      const step = steps[current];
      if (step?.getAttribute("data-step-kind") === "details" && !validateDetails(step)) return;
      showStep(current + 1);
    }
  });

  course.addEventListener("change", (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || input.type !== "radio") return;
    const step = input.closest("[data-training-step]");
    const feedback = step?.querySelector("[data-training-feedback]");
    const next = step?.querySelector("[data-training-next]");
    if (feedback instanceof HTMLElement) {
      feedback.className = "question-feedback";
      feedback.textContent = "";
    }
    if (next instanceof HTMLButtonElement) next.disabled = true;
  });

  course.addEventListener("submit", (event) => {
    if (!course.checkValidity()) {
      event.preventDefault();
      const invalid = course.querySelector(":invalid");
      const invalidStep = invalid?.closest("[data-training-step]");
      const index = invalidStep ? steps.indexOf(invalidStep) : -1;
      if (index >= 0) showStep(index);
      if (invalid instanceof HTMLInputElement || invalid instanceof HTMLSelectElement) invalid.reportValidity();
    }
  });

  course.classList.add("is-enhanced");
  showStep(0, false);
}
