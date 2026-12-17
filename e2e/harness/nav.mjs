/* The app shows a bottom bar (Home · Rent · Tenants · PGs · More); every
   other section is a tile on the "More" page. Opens a section either way. */
export async function goSection(page, id) {
  const direct = page.locator('#tabs button[data-tab="' + id + '"]');
  if (await direct.count()) { await direct.click(); return; }
  await page.locator('#tabs button[data-tab="more"]').click();
  await page.locator('.moretile[data-go="' + id + '"]').click();
}
/* Every section a role can reach: bottom bar + More tiles. */
export async function sectionLabels(page) {
  const bar = await page.locator("#tabs button").allInnerTexts();
  if (!(await page.locator('#tabs button[data-tab="more"]').count())) return bar;
  await page.locator('#tabs button[data-tab="more"]').click();
  const more = await page.locator(".moretile .ml").allInnerTexts();
  return bar.concat(more);
}
