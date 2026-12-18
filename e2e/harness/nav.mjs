/* Wide screens show every section as a tab across the top; phones show a
   bottom bar (Home · Rent · Tenants · PGs · More) and the rest as tiles on
   "More". Opens a section either way, using only the buttons on screen. */
export async function goSection(page, id) {
  const direct = page.locator('#tabs button[data-tab="' + id + '"]:visible');
  if (await direct.count()) { await direct.click(); return; }
  await page.locator('#tabs button[data-tab="more"]:visible').click();
  await page.locator('.moretile[data-go="' + id + '"]').click();
}
/* Every section a role can reach: the tabs on screen + More tiles. */
export async function sectionLabels(page) {
  const bar = await page.locator("#tabs button:visible").allInnerTexts();
  if (!(await page.locator('#tabs button[data-tab="more"]:visible').count())) return bar;
  await page.locator('#tabs button[data-tab="more"]:visible').click();
  const more = await page.locator(".moretile .ml").allInnerTexts();
  return bar.concat(more);
}
