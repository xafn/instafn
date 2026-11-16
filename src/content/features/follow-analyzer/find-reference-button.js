const ACTION_SELECTOR = "button, [role='button'], a[role='link']";
const OWN_ACTIONS = new Set(["Edit profile", "Edit Profile", "View archive", "Share profile"]);

export function findReferenceButton() {
  const actions = [...document.querySelectorAll(ACTION_SELECTOR)].filter(button =>
    OWN_ACTIONS.has(button.textContent?.trim()) && !button.closest(".instafn-modal-overlay") &&
    button.closest("header, section")
  );
  const button = actions.find(action => /^Edit profile$/i.test(action.textContent.trim()));
  if (!button) return null;
  const scope = button.closest("header") || button.closest("section");
  // Find the row containing separate native actions, not the first html-div
  // inside one button. Wait for the row if React is still building it.
  for (let container = button.parentElement; container && scope.contains(container); container = container.parentElement) {
    const branches = [...container.children].filter(child =>
      actions.some(action => child === action || child.contains(action))
    );
    if (branches.length < 2) continue;
    const wrapper = branches.find(child => child === button || child.contains(button));
    return { button, wrapper, container, branches, actions };
  }
  return null;
}
