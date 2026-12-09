// Open the owning page through its public controls before using a disclosure.
export async function openDetails(page, id) {
  const details = page.locator(`#${id}`);
  if (id === "queue-settings") await page.locator("#tab-task").click();
  if (id === "download-options") await page.locator("#tab-download").click();
  if (!(await details.evaluate((node) => node.open)))
    await details.locator(":scope > summary").click();
}
