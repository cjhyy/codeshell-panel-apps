import assert from "node:assert/strict";

// Probe the live installed module without opening a dialog, changing visibility
// or triggering a command. In particular Quant's market feed must stay asleep.
// Check the controls themselves since inactive tabs can hide their parents.
const controls = {
  "design-studio": ['[aria-controls="picker-project-path"]', ".file-cli", 2],
  "job-hunt-hq": ["#project-directory", "#project-details [data-requires-console]", 3],
  "quant-lab": [null, "#notes-console-hint, #sources-console-hint", 2],
  "video-download": ["#project-details", "#project-details .project-cli", 1],
};

export async function verifyGuestConsole(guest, present, untilGuest) {
  const id = guest.context.appId;
  assert.equal(guest.panel.hasConsole === true, present, `${id} desktop listing`);
  assert.equal(guest.context.capabilities.packageAssets.hasConsole, present, `${id} guest capability`);
  if (id === "starter-panel") {
    await untilGuest(guest, "document.getElementById('status').dataset.ready === 'true'");
    const prompt = await guest.execute(`({
      title: document.title,
      hidden: document.getElementById("terminal").hidden,
      command: document.querySelector("#terminal code").textContent,
    })`);
    assert.deepEqual(prompt, {
      title: id, hidden: !present, command: present ? "code-shell panel console " + id : "",
    });
    return;
  }
  if (id === "video-studio") {
    await untilGuest(guest, `(() => {
      const button = document.querySelector('button[data-action="projects"]');
      return Boolean(button?.title) && button.title.includes("常驻 CLI") === ${present};
    })()`);
    return;
  }
  const [directory, selector, count] = controls[id];
  await untilGuest(guest, `(() => {
    const directory = ${JSON.stringify(directory)};
    if (directory && document.querySelector(directory)?.hidden !== false) return false;
    const items = document.querySelectorAll(${JSON.stringify(selector)});
    return items.length === ${count} && Array.from(items).every(item =>
      item.hidden === ${!present} && (${present} || getComputedStyle(item).display === "none")
    );
  })()`);
}
